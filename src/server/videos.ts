/**
 * Server-only helpers for the video library.
 *
 * Responsibilities:
 *  - Resolve the configured videos folder (VIDEOS_DIRECTORY env var).
 *  - Scan it for common video files and build metadata (title from filename).
 *  - Generate thumbnails server-side with ffmpeg, cached on disk.
 *  - Resolve request-supplied filenames safely (no path traversal).
 *
 * This module is imported ONLY from /api/* server routes — never from
 * components — because it uses Node built-ins (fs, child_process).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { VideoMeta, VideosResponse } from "@/lib/types";

const execFileAsync = promisify(execFile);

/** File extensions treated as playable videos. */
export const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".avi", ".mov", ".mkv", ".m4v", ".ogv"]);

const FFMPEG_BIN = () => process.env["FFMPEG_PATH"] || "ffmpeg";
const FFPROBE_BIN = () => process.env["FFPROBE_PATH"] || "ffprobe";
let ffmpegAvailablePromise: Promise<boolean> | undefined;

function isFfmpegAvailable(): Promise<boolean> {
  if (!ffmpegAvailablePromise) {
    ffmpegAvailablePromise = execFileAsync(FFMPEG_BIN(), ["-version"], {
      timeout: 3_000,
    })
      .then(() => true)
      .catch(() => false);
  }
  return ffmpegAvailablePromise;
}

/**
 * The default folder comes from VIDEOS_DIRECTORY. Additional approved folders
 * can be configured through VIDEOS_ALLOWED_DIRECTORIES using the platform's
 * path delimiter; falls back to ./videos inside the project.
 * Examples: VIDEOS_DIRECTORY=C:\Users\Saurabh\Videos\UXU (Windows)
 *           VIDEOS_DIRECTORY=/Users/saurabh/Videos (macOS)
 */
export function getAllowedVideosDirectories(): string[] {
  const configured = [
    process.env["VIDEOS_DIRECTORY"],
    ...(process.env["VIDEOS_ALLOWED_DIRECTORIES"]?.split(path.delimiter) ?? []),
  ]
    .map((directory) => directory?.trim())
    .filter((directory): directory is string => Boolean(directory))
    .map((directory) => path.resolve(directory));
  const unique = [...new Set(configured)];
  return unique.length > 0 ? unique : [path.join(process.cwd(), "videos")];
}

function isAllowedVideosDirectory(directory: string): boolean {
  const resolved = path.resolve(directory);
  return getAllowedVideosDirectories().some((allowed) =>
    process.platform === "win32"
      ? allowed.toLowerCase() === resolved.toLowerCase()
      : allowed === resolved,
  );
}

export function getVideosDirectory(override?: string): string {
  const selected = override?.trim();
  if (selected) {
    if (!isAllowedVideosDirectory(selected)) {
      throw new Error(`The requested videos folder isn't approved: ${selected}`);
    }
    return path.resolve(selected);
  }
  const configured = process.env["VIDEOS_DIRECTORY"]?.trim();
  return configured
    ? path.resolve(configured)
    : (getAllowedVideosDirectories()[0] ?? path.join(process.cwd(), "videos"));
}

/** Content-Type for a video extension, for correct playback in browsers. */
export function contentTypeFor(extension: string): string {
  switch (extension.toLowerCase()) {
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".ogv":
      return "video/ogg";
    case ".mov":
      return "video/quicktime";
    case ".avi":
      return "video/x-msvideo";
    case ".mkv":
      return "video/x-matroska";
    default:
      return "application/octet-stream";
  }
}

/**
 * Safely resolve a user-supplied filename inside the videos folder.
 * Returns null when the path escapes the folder (path traversal attempt).
 */
export function safeResolveVideoPath(fileName: string, directory?: string): string | null {
  if (directory?.trim() && !isAllowedVideosDirectory(directory)) return null;
  const dir = getVideosDirectory(directory);
  const resolved = path.resolve(dir, fileName);
  if (resolved !== dir && !resolved.startsWith(dir + path.sep)) return null;
  return resolved;
}

/** Probe duration (seconds) with ffprobe; null when unavailable. */
async function probeDuration(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      FFPROBE_BIN(),
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { timeout: 10_000 },
    );
    const seconds = Number.parseFloat(stdout.trim());
    return Number.isFinite(seconds) ? seconds : null;
  } catch {
    return null;
  }
}

/** Probe the video dimensions with ffprobe; null when unavailable. */
async function probeResolution(filePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      FFPROBE_BIN(),
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height",
        "-of",
        "csv=s=x:p=0",
        filePath,
      ],
      { timeout: 10_000 },
    );
    const match = /^(\d+)x(\d+)$/.exec(stdout.trim());
    if (!match) return null;

    const width = Number(match[1]);
    const height = Number(match[2]);
    return height >= 2160
      ? "4K"
      : height >= 1440
        ? "1440p"
        : height >= 1080
          ? "1080p"
          : height >= 720
            ? "720p"
            : `${width}x${height}`;
  } catch {
    return null;
  }
}

/** Clean common release prefixes and trailing resolution tags from a title. */
export function titleAndFilenameInfo(fileName: string): {
  title: string;
  filenameResolution: string | null;
} {
  const extension = path.extname(fileName);
  const baseName = path.basename(fileName, extension);
  const afterBracket = baseName.includes("]")
    ? baseName.slice(baseName.indexOf("]") + 1).trim()
    : baseName.trim();
  const resolutionMatch = /(?:\(|\[)?(\d{3,4})p?(?:\)|\])?\s*$/i.exec(afterBracket);
  const filenameResolution = resolutionMatch ? `${resolutionMatch[1]}p` : null;
  const title = afterBracket.replace(/\s*(?:\(|\[)?\d{3,4}p?(?:\)|\])?\s*$/i, "").trim();

  return { title: title || baseName, filenameResolution };
}

/**
 * Generate (or reuse from cache) a JPEG thumbnail for a video.
 * The frame is grabbed ~10% into the file with ffmpeg; the cache key includes
 * file size + mtime so edited videos get fresh thumbnails automatically.
 * Returns the absolute path of the cached JPEG, or null on failure.
 */
export async function getThumbnailPath(
  fileName: string,
  directory?: string,
): Promise<string | null> {
  const filePath = safeResolveVideoPath(fileName, directory);
  if (!filePath) return null;

  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat || !fileStat.isFile()) return null;

  const cacheDir =
    process.env["THUMBNAIL_CACHE_DIR"] || path.join(tmpdir(), "lumen-video-thumbnails");
  await mkdir(cacheDir, { recursive: true });

  const key = createHash("sha1")
    .update(`${fileName}:${fileStat.size}:${fileStat.mtimeMs}`)
    .digest("hex");
  const outputPath = path.join(cacheDir, `${key}.jpg`);
  if (existsSync(outputPath)) return outputPath;

  const duration = await probeDuration(filePath);
  // Grab a representative frame: ~10% in, clamped for very short/long files.
  const seekAt =
    duration && duration > 4 ? Math.min(duration * 0.1, 60) : Math.max((duration ?? 4) * 0.25, 0);

  try {
    await execFileAsync(
      FFMPEG_BIN(),
      [
        "-ss",
        seekAt.toFixed(2),
        "-i",
        filePath,
        "-frames:v",
        "1",
        "-vf",
        "scale=640:-2",
        "-q:v",
        "4",
        "-y",
        outputPath,
      ],
      { timeout: 30_000 },
    );
  } catch {
    return null;
  }
  return existsSync(outputPath) ? outputPath : null;
}

/**
 * Scan the videos folder and build the metadata list shown in the UI.
 * Never throws: unreadable folders and unreadable files are reported as
 * data (error string / skipped entry) so the UI can show a friendly state.
 */
export async function listVideos(directory?: string): Promise<VideosResponse> {
  const allowedDirectories = getAllowedVideosDirectories();
  if (directory?.trim() && !isAllowedVideosDirectory(directory)) {
    return {
      videos: [],
      sourceDir: getVideosDirectory(),
      allowedDirectories,
      error: "That folder isn't approved. Add it to VIDEOS_ALLOWED_DIRECTORIES and restart.",
    };
  }
  const dir = getVideosDirectory(directory);
  const thumbnailsAvailable = await isFfmpegAvailable();

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const detail =
      code === "ENOENT"
        ? `The configured videos folder doesn't exist: ${dir}`
        : `The videos folder couldn't be read: ${dir}`;
    return { videos: [], sourceDir: dir, allowedDirectories, error: detail };
  }

  const videoFiles = entries.filter(
    (entry) => entry.isFile() && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
  );

  const metas = await Promise.all(
    videoFiles.map(async (entry): Promise<VideoMeta | null> => {
      const filePath = path.join(dir, entry.name);
      const fileStat = await stat(filePath).catch(() => null);
      if (!fileStat || !fileStat.isFile()) return null; // unreadable → skip

      const { title, filenameResolution } = titleAndFilenameInfo(entry.name);
      const query = `?file=${encodeURIComponent(entry.name)}${directory ? `&path=${encodeURIComponent(dir)}` : ""}`;
      const duration = await probeDuration(filePath);
      const resolution = (await probeResolution(filePath)) ?? filenameResolution;

      return {
        id: `${title.toLowerCase().replace(/\s+/g, "-")}-${fileStat.size}`,
        title,
        fileName: entry.name,
        sizeBytes: fileStat.size,
        modifiedAt: fileStat.mtimeMs,
        durationSeconds: duration,
        resolution,
        streamUrl: `/api/videos/stream${query}`,
        thumbnailUrl: thumbnailsAvailable ? `/api/videos/thumbnail${query}` : null,
      };
    }),
  );

  const videos = metas
    .filter((meta): meta is VideoMeta => meta !== null)
    .sort((a, b) => a.title.localeCompare(b.title));

  return {
    videos,
    sourceDir: dir,
    allowedDirectories,
    error: videos.length === 0 ? `No video files found in ${dir}` : null,
  };
}
