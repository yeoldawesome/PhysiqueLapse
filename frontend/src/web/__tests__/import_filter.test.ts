import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../settings";
import * as PF from "../services/physique_filter";
import { poseDecisive } from "../services/import_filter";

/** poseDecisive is exact: whenever it fixes a decision, every pose in [0, 1] gives that decision. */
describe("poseDecisive (exact early exit)", () => {
  it("never changes a decision, for many weights and thresholds", () => {
    let skipped = 0;
    let total = 0;
    for (const wc of [0, 0.3, 0.65, 0.9, 1])
      for (const wp of [0, 0.1, 0.35, 0.7])
        for (const accept of [0.5, 0.7, 0.9])
          for (const reject of [0.1, 0.3, 0.5]) {
            const s = { ...DEFAULTS, filter_clip_weight: wc, filter_pose_weight: wp, filter_accept: accept, filter_reject: reject };
            for (let ci = 0; ci <= 1000; ci += 7) {
              const clip = ci / 1000;
              if (clip < s.filter_pose_gate) continue;
              total++;
              const d = poseDecisive(clip, s);
              if (!d) continue;
              skipped++;
              for (let pi = 0; pi <= 100; pi += 4) expect(PF.decide(PF.combine(clip, pi / 100, s), s)).toBe(d);
            }
          }
    expect(skipped).toBeGreaterThan(0);
    expect(skipped).toBeLessThan(total);
  });
  it("defaults: pose is always needed once clip passes the gate (0.65 clip alone cannot reach 0.7)", () => {
    for (let ci = 150; ci <= 1000; ci++) expect(poseDecisive(ci / 1000, DEFAULTS)).toBeNull();
  });
  it("pose weight 0 never needs pose", () => {
    const s = { ...DEFAULTS, filter_pose_weight: 0 };
    expect(poseDecisive(0.9, s)).toBe("auto_accept");
    expect(poseDecisive(0.2, s)).toBe("auto_reject");
  });
});
