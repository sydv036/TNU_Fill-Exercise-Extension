import { describe, expect, it } from "vitest";
import { applyScormRate, effectiveScormTimelineRate, findScormNextButton, hasBlockingScormInteraction, normalizeScormSettings } from "../src/scorm-accelerator";

function doc(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("SCORM accelerator", () => {
  it("supports the selected 8x rate and clamps unsafe delay values", () => {
    expect(normalizeScormSettings({ scormEnabled: true, scormPlaybackRate: 8, scormAutoNext: true, scormNextDelayMs: 99_000, scormPauseOnInteraction: true })).toMatchObject({ scormPlaybackRate: 8, scormNextDelayMs: 10_000 });
    expect(normalizeScormSettings({ scormEnabled: true, scormPlaybackRate: 7, scormAutoNext: true, scormNextDelayMs: -1, scormPauseOnInteraction: true })).toMatchObject({ scormPlaybackRate: 1, scormNextDelayMs: 0 });
  });

  it("applies both current and default playback rate without seeking", () => {
    const audio = doc("<audio></audio>").querySelector("audio")!;
    const before = audio.currentTime;
    applyScormRate(audio, 8);
    expect(audio.playbackRate).toBe(8);
    expect(audio.defaultPlaybackRate).toBe(8);
    expect(audio.currentTime).toBe(before);
  });

  it.each([[10, 10], [15, 15], [20, 16], [30, 16], [40, 16], [50, 16]])("accepts %sx and applies %sx without seeking", (requested, effective) => {
    expect(normalizeScormSettings({ scormEnabled: true, scormPlaybackRate: requested, scormAutoNext: true, scormNextDelayMs: 750, scormPauseOnInteraction: true }).scormPlaybackRate).toBe(requested);
    expect(effectiveScormTimelineRate(requested)).toBe(requested);
    for (const media of doc("<audio></audio><video></video>").querySelectorAll<HTMLMediaElement>("audio, video")) {
      media.currentTime = 2;
      applyScormRate(media, requested);
      expect(media.playbackRate).toBe(effective);
      expect(media.defaultPlaybackRate).toBe(effective);
      expect(media.currentTime).toBe(2);
    }
  });

  it.each([0, -1, 60, 51, NaN, Infinity])("rejects unsupported timeline rate %s", (rate) => {
    expect(effectiveScormTimelineRate(rate)).toBe(1);
  });

  it("finds the real enabled next-slide control and ignores disabled controls", () => {
    const document = doc('<button disabled>TIẾP</button><button aria-label="next slide">TIẾP</button>');
    expect(findScormNextButton(document)?.getAttribute("aria-label")).toBe("next slide");
  });

  it("pauses for real slide interactions but ignores player controls", () => {
    expect(hasBlockingScormInteraction(doc('<div id="playerView"><button aria-label="pause"></button></div>'))).toBe(false);
    expect(hasBlockingScormInteraction(doc('<div id="playerView"><input type="radio" name="answer"></div>'))).toBe(true);
  });
});
