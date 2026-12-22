import { describe, expect, it } from "vitest";
import { safeGithubImageUrl } from "./markdown.ts";

describe("safeGithubImageUrl", () => {
  it("accepts GitHub-hosted screenshots and avatars", () => {
    for (const url of [
      "https://github.com/user-attachments/assets/abc",
      "https://www.github.com/user-attachments/assets/abc?raw=1",
      "https://github.com/acme/app/assets/abc",
      "https://user-images.githubusercontent.com/1/shot.png",
      "https://private-user-images.githubusercontent.com/1/shot.png?jwt=x",
      "https://avatars.githubusercontent.com/u/1?v=4",
      "https://foo.githubusercontent.com/asset.png",
    ]) {
      expect(safeGithubImageUrl(url), url).toBe(url);
    }
  });

  it("resolves root-relative attachment paths against GitHub", () => {
    expect(safeGithubImageUrl("/user-attachments/assets/abc")).toBe("https://github.com/user-attachments/assets/abc");
  });

  it("rejects other hosts, protocols and deceptive URLs", () => {
    for (const url of [
      "",
      "https://tracker.example/pixel.png",
      "http://github.com/user-attachments/assets/abc",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "//tracker.example/user-attachments/assets/abc",
      "https://github.com.evil.example/user-attachments/assets/abc",
      "https://evilgithubusercontent.com/asset.png",
      "https://.githubusercontent.com/asset.png",
      "https://github.com/",
      "https://github.com/acme/app/issues/1",
      "https://tracker.example@github.com/user-attachments/assets/abc",
      "https://github.com:8443/user-attachments/assets/abc",
    ]) {
      expect(safeGithubImageUrl(url), url).toBeUndefined();
    }
  });
});
