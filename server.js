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
// Carousel publishing is a separate (image) path; keep it behind a flag so the
// video formats can be deployed and verified before turning carousel on.
const ENABLE_CAROUSEL = String(process.env.ENABLE_CAROUSEL || "false") === "true";
const CAROUSEL_MAX_SLIDES = parseInt(process.env.CAROUSEL_MAX_SLIDES || "8", 10);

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

// ---- Kling 3.0 Pro image-to-video (via fal.ai queue) ----
// Animate a still image into a short cinematic clip with real motion.
// Audio OFF (we lay ElevenLabs voiceover over it in the FFmpeg step).
const KLING_ENDPOINT = "fal-ai/kling-video/v3/pro/image-to-video";
const KLING_DURATION = process.env.KLING_DURATION || "5"; // seconds per animated clip

// Upload a local file to fal storage, return its public URL.
async function falUpload(filePath) {
  const bytes = fs.readFileSync(filePath);
  // Step 1: ask fal for an upload target
  const initRes = await fetch("https://rest.alpha.fal.ai/storage/upload/initiate", {
    method: "POST",
    headers: { "Authorization": `Key ${FAL_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ content_type: "image/jpeg", file_name: path.basename(filePath) }),
  });
  if (!initRes.ok) throw new Error(`fal upload initiate failed ${initRes.status}: ${await initRes.text()}`);
  const { upload_url, file_url } = await initRes.json();
  // Step 2: PUT the bytes
  const putRes = await fetch(upload_url, {
    method: "PUT",
    headers: { "Content-Type": "image/jpeg" },
    body: bytes,
  });
  if (!putRes.ok) throw new Error(`fal upload PUT failed ${putRes.status}: ${await putRes.text()}`);
  return file_url;
}

// Submit a Kling job, poll until done, download the resulting mp4.
async function genVideo(imagePath, prompt, outPath) {
  const startUrl = await falUpload(imagePath);

  // Submit to the queue
  const submitRes = await fetch(`https://queue.fal.run/${KLING_ENDPOINT}`, {
    method: "POST",
    headers: { "Authorization": `Key ${FAL_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      start_image_url: startUrl,
      prompt: prompt || "Subtle cinematic motion, gentle camera push-in, natural movement. Premium, polished, modern.",
      duration: KLING_DURATION,
      generate_audio: false,
    }),
  });
  if (!submitRes.ok) throw new Error(`Kling submit failed ${submitRes.status}: ${await submitRes.text()}`);
  const submit = await submitRes.json();
  const statusUrl = submit.status_url;
  const responseUrl = submit.response_url;
  if (!statusUrl || !responseUrl) throw new Error("Kling submit returned no status/response url: " + JSON.stringify(submit).slice(0, 200));

  // Poll (Kling clips typically take ~1-3 min)
  const deadline = Date.now() + 8 * 60 * 1000; // 8 min cap
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 6000));
    const st = await fetch(statusUrl, { headers: { "Authorization": `Key ${FAL_KEY}` } });
    if (!st.ok) continue;
    const sj = await st.json();
    if (sj.status === "COMPLETED") break;
    if (sj.status === "FAILED" || sj.status === "ERROR") {
      throw new Error("Kling job failed: " + JSON.stringify(sj).slice(0, 200));
    }
  }

  const resp = await fetch(responseUrl, { headers: { "Authorization": `Key ${FAL_KEY}` } });
  if (!resp.ok) throw new Error(`Kling result fetch failed ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const vurl = data?.video?.url || data?.data?.video?.url;
  if (!vurl) throw new Error("Kling returned no video url: " + JSON.stringify(data).slice(0, 200));
  await download(vurl, outPath);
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

async function renderScene(scene, voiceId, idx, workDir, animate) {
  const audioPath = path.join(workDir, `a${idx}.mp3`);
  const imgPath = path.join(workDir, `i${idx}.jpg`);
  const vidPath = path.join(workDir, `v${idx}.mp4`);
  const outPath = path.join(workDir, `s${idx}.mp4`);

  await tts(scene.text, voiceId, audioPath);
  await resolveImage(scene, imgPath);
  const dur = await durationOf(audioPath);

  const caption = escapeDrawText(wrap(scene.caption || scene.text));
  const frames = Math.max(1, Math.round(dur * 30));

  // Caption overlay (shared by both paths)
  const captionVf =
    `drawbox=y=ih-360:color=black@0.55:width=iw:height=360:t=fill,` +
    `drawtext=text='${caption}':fontcolor=white:fontsize=52:` +
    `x=(w-text_w)/2:y=h-300:line_spacing=12:` +
    `fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`;

  if (animate) {
    // Animate the still into a real-motion clip, then loop/trim it to the
    // voiceover length and burn the caption over the moving video.
    try {
      await genVideo(imgPath, scene.videoPrompt || scene.imagePrompt, vidPath);
    } catch (err) {
      console.error(`Scene ${idx} animation failed, falling back to still:`, err.message);
      return renderScene(scene, voiceId, idx, workDir, false);
    }
    // The Kling clip is silent and ~KLING_DURATION long; the voiceover may be
    // longer, so loop the video to cover the audio, then cut to audio length.
    const vf =
      `scale=1080:1920:force_original_aspect_ratio=increase,` +
      `crop=1080:1920,` +
      captionVf;
    await execFileP("ffmpeg", [
      "-y",
      "-stream_loop", "-1", "-i", vidPath,
      "-i", audioPath,
      "-vf", vf,
      "-t", String(dur),
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k",
      "-shortest",
      outPath,
    ]);
    return outPath;
  }

  // Ken-Burns slow zoom + caption overlay on the still (unchanged path).
  const vf =
    `scale=1080:1920:force_original_aspect_ratio=increase,` +
    `crop=1080:1920,` +
    `zoompan=z='min(zoom+0.0008,1.15)':d=${frames}:s=1080x1920:fps=30,` +
    captionVf;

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

// ---- Carousel slide rendering ----
// Build one branded 1080x1350 (4:5) slide PNG: the Flux image as background,
// darkened, with large wrapped text + a slide counter. 4:5 is the IG-friendly
// portrait ratio; the FIRST slide's ratio governs the whole carousel.
async function renderSlide(scene, idx, total, workDir) {
  const imgPath = path.join(workDir, `ci${idx}.jpg`);
  const outPath = path.join(workDir, `slide${idx}.png`);
  await resolveImage(scene, imgPath);

  const title = escapeDrawText(wrap(scene.caption || scene.text, 20));
  const counter = `${idx + 1}/${total}`;
  const isFirst = idx === 0;
  const isLast = idx === total - 1;
  // Slightly different treatment for cover vs body vs CTA slide.
  const titleSize = isFirst ? 76 : 60;
  const titleY = isFirst ? "(h-text_h)/2-80" : "h*0.62";

  const filters = [
    `scale=1080:1350:force_original_aspect_ratio=increase`,
    `crop=1080:1350`,
    `eq=brightness=-0.12`,
    `drawbox=y=0:color=black@0.30:width=iw:height=ih:t=fill`,
    `drawtext=text='${title}':fontcolor=white:fontsize=${titleSize}:` +
      `x=(w-text_w)/2:y=${titleY}:line_spacing=14:` +
      `box=1:boxcolor=black@0.35:boxborderw=28:` +
      `fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`,
    `drawtext=text='${counter}':fontcolor=white@0.85:fontsize=40:` +
      `x=w-text_w-50:y=50:` +
      `fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`,
  ];
  if (!isFirst && !isLast) {
    // swipe hint on body slides
    filters.push(
      `drawtext=text='swipe →':fontcolor=white@0.8:fontsize=38:` +
      `x=w-text_w-50:y=h-90:` +
      `fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`
    );
  }

  await execFileP("ffmpeg", [
    "-y",
    "-i", imgPath,
    "-vf", filters.join(","),
    "-frames:v", "1",
    outPath,
  ]);
  return outPath;
}

// Render a carousel: N slide PNGs, return their public file URLs.
async function runCarouselJob(id, scenes, workDir) {
  const slides = scenes.slice(0, CAROUSEL_MAX_SLIDES);
  const urls = [];
  for (let i = 0; i < slides.length; i++) {
    const p = await renderSlide(slides[i], i, slides.length, workDir);
    const name = `${id}_slide${i}.png`;
    const dest = path.join(TMP, "out", name);
    fs.copyFileSync(p, dest);
    urls.push(`${PUBLIC_URL}/files/${name}`);
  }
  return urls;
}

// In-memory job store. { status: 'processing'|'done'|'error', videoUrl?, error? }
const jobs = {};

// Run the full render in the background, updating the job record as it goes.
async function runJob(id, scenes, voiceId, format) {
  const workDir = path.join(TMP, id);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    // CAROUSEL path: render still slides, publish as a multi-image post.
    if (format === "carousel" && ENABLE_CAROUSEL) {
      const imageUrls = await runCarouselJob(id, scenes, workDir);
      fs.rmSync(workDir, { recursive: true, force: true });
      jobs[id] = { status: "done", type: "carousel", imageUrls };
      return;
    }

    // VIDEO path (standard / listicle / wildcard all render as video).
    // Decide which scenes get real motion (Kling) vs Ken-Burns still.
    // Rule: the hook (scene 0) always animates, plus any scene explicitly
    // flagged (scene.animate === true) or marked as the product/demo beat.
    // Hard-capped by MAX_ANIMATED_SCENES (default 2) to control cost.
    const maxAnimated = parseInt(process.env.MAX_ANIMATED_SCENES || "2", 10);
    const animateIdx = new Set();
    animateIdx.add(0); // hook
    scenes.forEach((s, i) => {
      const flagged = s.animate === true ||
        /demo|product|dashboard|screen|in[- ]app|shows|watch/i.test(`${s.sceneType || ""} ${s.caption || ""}`);
      if (flagged) animateIdx.add(i);
    });
    // Trim to the cap, preserving order (hook first).
    const animatedList = [...animateIdx].sort((a, b) => a - b).slice(0, maxAnimated);
    const animatedSet = new Set(animatedList);

    const clips = [];
    for (let i = 0; i < scenes.length; i++) {
      clips.push(await renderScene(scenes[i], voiceId || DEFAULT_VOICE, i, workDir, animatedSet.has(i)));
    }

    const listPath = path.join(workDir, "list.txt");
    fs.writeFileSync(listPath, clips.map((c) => `file '${c}'`).join("\n"));

    const finalName = `${id}.mp4`;
    const finalPath = path.join(TMP, "out", finalName);
    // Re-encode on concat (not -c copy): animated (Kling) and still (Ken-Burns)
    // clips take different render paths, so re-encoding guarantees a clean,
    // uniform stitch even if encode params drift slightly between them.
    await execFileP("ffmpeg", [
      "-y",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k",
      finalPath,
    ]);

    fs.rmSync(workDir, { recursive: true, force: true });
    jobs[id] = { status: "done", type: "video", videoUrl: `${PUBLIC_URL}/files/${finalName}` };
  } catch (err) {
    console.error(`Job ${id} failed:`, err);
    jobs[id] = { status: "error", error: String(err.message || err) };
  }
}

// Kick off a render. Returns a jobId immediately; work continues in background.
app.post("/render", (req, res) => {
  const { scenes, voiceId, format } = req.body || {};
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: "scenes[] required" });
  }
  const id = crypto.randomBytes(6).toString("hex");
  jobs[id] = { status: "processing" };
  // Fire and forget — do NOT await; respond right away.
  runJob(id, scenes, voiceId, format || "standard");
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
