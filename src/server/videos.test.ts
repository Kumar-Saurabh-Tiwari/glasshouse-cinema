import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { getVideosDirectory, safeResolveVideoPath } from "@/server/videos";

const originalVideosDirectory = process.env["VIDEOS_DIRECTORY"];
const originalAllowedDirectories = process.env["VIDEOS_ALLOWED_DIRECTORIES"];

afterEach(() => {
  if (originalVideosDirectory === undefined) {
    delete process.env["VIDEOS_DIRECTORY"];
  } else {
    process.env["VIDEOS_DIRECTORY"] = originalVideosDirectory;
  }
  if (originalAllowedDirectories === undefined) {
    delete process.env["VIDEOS_ALLOWED_DIRECTORIES"];
  } else {
    process.env["VIDEOS_ALLOWED_DIRECTORIES"] = originalAllowedDirectories;
  }
});

describe("getVideosDirectory", () => {
  it("uses the configured folder by default", () => {
    process.env["VIDEOS_DIRECTORY"] = "D:\\xmeta-data\\UXU";
    delete process.env["VIDEOS_ALLOWED_DIRECTORIES"];

    expect(getVideosDirectory()).toBe(path.resolve("D:\\xmeta-data\\UXU"));
  });

  it("allows additional configured folders and rejects unapproved paths", () => {
    process.env["VIDEOS_DIRECTORY"] = "D:\\xmeta-data\\UXU";
    process.env["VIDEOS_ALLOWED_DIRECTORIES"] = ["E:\\Movies", "F:\\Films"].join(path.delimiter);

    expect(getVideosDirectory("E:\\Movies")).toBe(path.resolve("E:\\Movies"));
    expect(() => getVideosDirectory("C:\\Users\\Public\\Videos")).toThrow(
      "The requested videos folder isn't approved",
    );
    expect(safeResolveVideoPath("movie.mp4", "C:\\Users\\Public\\Videos")).toBeNull();
  });
});
