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
const FAL_KEY = process.env.FAL_API_KEY;
const DEFAULT_VOICE = process.env.ELEVENLABS_VOICE_ID || "21m00Tcm4TlvDq8ikWAM"; // Rachel
const TMP = process.env.TMP_DIR || "/tmp/posteaze";
const RAW_BASE = process.env.PUBLIC_BASE_URL || ""; // e.g. posteaze-render.up.railway.app
// Always normalize to a full https:// URL, no matter how the env var is set.
const PUBLIC_BASE = RAW_BASE.replace(/^https?:\/\//, "").replace(/\/$/, "");
const PUBLIC_URL = PUBLIC_BASE ? `https://${PUBLIC_BASE}` : "";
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

// Generate an image from a text prompt via fal.ai Flux 2 Pro, write it to disk.
// Flux 2 Pro returns a hosted URL (not base64), which we then download.
async function genImage(prompt, outPath) {
  const res = await fetch("https://fal.run/fal-ai/flux-2-pro", {
    method: "POST",
    headers: {
      "Authorization": `Key ${FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt,
      image_size: "portrait_16_9",
      output_format: "jpeg",
      enable_safety_checker: true,
    }),
  });
  if (!res.ok) throw new Error(`Image gen failed ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const url = data?.images?.[0]?.url;
  if (!url) throw new Error("Image gen returned no image url: " + JSON.stringify(data).slice(0, 200));
  await download(url, outPath);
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
  const frames = Math.max(1, Math.round(dur * 30));

  // Ken-Burns slow zoom + caption overlay, full 1080x1920 @ 30fps.
  const vf =
    `scale=1080:1920:force_original_aspect_ratio=increase,` +
    `crop=1080:1920,` +
    `zoompan=z='min(zoom+0.0008,1.15)':d=${frames}:s=1080x1920:fps=30,` +
    `drawbox=y=ih-360:color=black@0.55:width=iw:height=360:t=fill,` +
    `drawtext=text='${caption}':fontcolor=white:fontsize=52:` +
    `x=(w-text_w)/2:y=h-300:line_spacing=12:` +
    `fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`;

  await execFileP("ffmpeg", [
    "-y",
    "-loop", "1", "-i", imgPath,
    "-i", audioPath,
    "-vf", vf,
    "-t", String(dur),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k",
    "-shortest",
    outPath,
  ]);

  return outPath;
}

// In-memory job store. { status: 'processing'|'done'|'error', videoUrl?, error? }
const jobs = {};

// Run the full render in the background, updating the job record as it goes.
async function runJob(id, scenes, voiceId) {
  const workDir = path.join(TMP, id);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const clips = [];
    for (let i = 0; i < scenes.length; i++) {
      clips.push(await renderScene(scenes[i], voiceId || DEFAULT_VOICE, i, workDir));
    }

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

    fs.rmSync(workDir, { recursive: true, force: true });
    jobs[id] = { status: "done", videoUrl: `${PUBLIC_URL}/files/${finalName}` };
  } catch (err) {
    console.error(`Job ${id} failed:`, err);
    jobs[id] = { status: "error", error: String(err.message || err) };
  }
}

// Kick off a render. Returns a jobId immediately; work continues in background.
app.post("/render", (req, res) => {
  const { scenes, voiceId } = req.body || {};
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: "scenes[] required" });
  }
  const id = crypto.randomBytes(6).toString("hex");
  jobs[id] = { status: "processing" };
  // Fire and forget — do NOT await; respond right away.
  runJob(id, scenes, voiceId);
  res.json({ jobId: id, status: "processing" });
});

// Poll a job's status. Returns { status, videoUrl? } or { status:'error', error }.
app.get("/status/:id", (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.status(404).json({ status: "not_found" });
  res.json(job);
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Posteaze render service on :${PORT}`));
