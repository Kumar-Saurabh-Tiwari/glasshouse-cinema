/**
 * GET /api/videos — list every video in the configured folder.
 * Returns metadata for each file: title (filename without extension),
 * size, duration, and URLs for streaming + server-generated thumbnails.
 */
import { createFileRoute } from "@tanstack/react-router";

import { getAllowedVideosDirectories, listVideos } from "@/server/videos";

export const Route = createFileRoute("/api/videos")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const directory = new URL(request.url).searchParams.get("path") ?? undefined;
          const result = await listVideos(directory);
          return Response.json(result);
        } catch (err) {
          console.error("[api/videos] failed to list videos:", err);
          return Response.json(
            {
              videos: [],
              sourceDir: "",
              allowedDirectories: getAllowedVideosDirectories(),
              error: "Unexpected error while reading the videos folder.",
            },
            { status: 500 },
          );
        }
      },
    },
  },
});
