/**
 * Posteaze Video Render Service
 * --------------------------------
 * n8n cannot render video. This small service does the heavy lifting:
 *   POST /render  -> { scenes:[{text, imageUrl}], voiceId } 
 *                 -> returns { videoUrl } (a 1080x1920 vertical MP4)
 *
 * Pipeline per request:
 *   1. For each scene, call ElevenLabs TTS -> mp3
 *   2. Download each scene image (Claude-generated visual concept)
 *   3. FFmpeg: Ken-Burns pan/zoom each image for the duration of its audio,
 *      overlay caption text, concat all scenes, mux the joined narration track
 *   4. Upload final MP4 to public storage, return the URL for Late API
 *
 * Deploy this on Railway/Render next to your existing Replit backend.
 * Requires ffmpeg in the container (Dockerfile included).
 */

const express = require("express");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const crypto = require("crypto");

const execFileP = promisify(execFile);
const app = express();
app.use(express.json({ limit: "2mb" }));

const ELEVEN_KEY = process.env.ELEVENLABS_API_KEY;
const OPENAI_KEY = process.env.OPENAI_API_KEY;
const DEFAULT_VOICE = process.env.ELEVENLABS_VOICE_ID || "21m00Tcm4TlvDq8ikWAM"; // Rachel
const TMP = process.env.TMP_DIR || "/tmp/posteaze";
const PUBLIC_BASE = process.env.PUBLIC_BASE_URL; // e.g. https://posteaze-render.up.railway.app
const PORT = process.env.PORT || 3000;

fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(path.join(TMP, "out"), { recursive: true });

// Serve finished videos so Late can fetch them by URL
app.use("/files", express.static(path.join(TMP, "out")));

async function tts(text, voiceId, outPath) {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": ELEVEN_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        model_id: "eleven_turbo_v2_5",
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    }
  );
  if (!res.ok) throw new Error(`TTS failed ${res.status}: ${await res.text()}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(outPath, buf);
}

async function download(url, outPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Image fetch failed ${res.status}`);
  fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
}

// Generate an image from a text prompt via gpt-image-1, write it to disk.
// Keeps the heavy base64 inside this service so it never travels through n8n.
async function genImage(prompt, outPath) {
  const res = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${OPENAI_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-image-1",
      prompt,
      n: 1,
      size: "1024x1024",
      quality: "low",
    }),
  });
  if (!res.ok) throw new Error(`Image gen failed ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const b64 = data?.data?.[0]?.b64_json;
  if (!b64) throw new Error("Image gen returned no b64_json");
  writeB64(b64, outPath);
}

// Write a base64-encoded image straight to disk.
// Accepts raw base64 or a data: URI; tolerates whitespace/newlines.
function writeB64(b64, outPath) {
  const clean = String(b64).replace(/^data:image\/\w+;base64,/, "").replace(/\s/g, "");
  fs.writeFileSync(outPath, Buffer.from(clean, "base64"));
}

// Resolve a scene's image to a file: generate from prompt, or accept b64/url.
async function resolveImage(scene, outPath) {
  if (scene.imagePrompt) {
    await genImage(scene.imagePrompt, outPath);
  } else if (scene.imageB64) {
    writeB64(scene.imageB64, outPath);
  } else if (scene.imageUrl) {
    await download(scene.imageUrl, outPath);
  } else {
    throw new Error("scene has no imagePrompt, imageB64, or imageUrl");
  }
}

// Get audio duration via ffprobe
async function durationOf(file) {
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  return parseFloat(stdout.trim());
}

function escapeDrawText(s) {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\u2019")
    .replace(/%/g, "\\%");
}

// Wrap caption to ~24 chars/line so it fits the 1080px width
function wrap(text, width = 24) {
  const words = text.split(/\s+/);
  const lines = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > width) {
      lines.push(line.trim());
      line = w;
    } else {
      line += " " + w;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines.join("\n");
}

async function renderScene(scene, voiceId, idx, workDir) {
  const audioPath = path.join(workDir, `a${idx}.mp3`);
  const imgPath = path.join(workDir, `i${idx}.jpg`);
  const outPath = path.join(workDir, `s${idx}.mp4`);

  await tts(scene.text, voiceId, audioPath);
  await resolveImage(scene, imgPath);
  const dur = await durationOf(audioPath);

  const caption = escapeDrawText(wrap(scene.caption || scene.text));
  const frames = Math.max(1, Math.round(dur * 24));

  // Ken-Burns slow zoom + caption overlay, render to a silent clip then add audio.
  // 720x1280 @ 24fps keeps memory/CPU low enough for Railway's instance.
  const vf =
    `scale=720:1280:force_original_aspect_ratio=increase,` +
    `crop=720:1280,` +
    `zoompan=z='min(zoom+0.0008,1.15)':d=${frames}:s=720x1280:fps=24,` +
    `drawbox=y=ih-240:color=black@0.55:width=iw:height=240:t=fill,` +
    `drawtext=text='${caption}':fontcolor=white:fontsize=36:` +
    `x=(w-text_w)/2:y=h-200:line_spacing=10:` +
    `fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`;

  await execFileP("ffmpeg", [
    "-y",
    "-loop", "1", "-i", imgPath,
    "-i", audioPath,
    "-vf", vf,
    "-t", String(dur),
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k",
    "-shortest",
    outPath,
  ]);

  return outPath;
}

app.post("/render", async (req, res) => {
  const { scenes, voiceId } = req.body || {};
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: "scenes[] required" });
  }
  const id = crypto.randomBytes(6).toString("hex");
  const workDir = path.join(TMP, id);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const clips = [];
    for (let i = 0; i < scenes.length; i++) {
      clips.push(await renderScene(scenes[i], voiceId || DEFAULT_VOICE, i, workDir));
    }

    // Concat list
    const listPath = path.join(workDir, "list.txt");
    fs.writeFileSync(listPath, clips.map((c) => `file '${c}'`).join("\n"));

    const finalName = `${id}.mp4`;
    const finalPath = path.join(TMP, "out", finalName);
    await execFileP("ffmpeg", [
      "-y",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-c", "copy",
      finalPath,
    ]);

    // cleanup scene work dir (keep final)
    fs.rmSync(workDir, { recursive: true, force: true });

    const videoUrl = `${PUBLIC_BASE}/files/${finalName}`;
    res.json({ videoUrl, scenes: scenes.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Posteaze render service on :${PORT}`));
