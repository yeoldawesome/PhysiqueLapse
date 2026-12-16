/** Joint weights of the joints-based fit (no imports, so workers can use it). */
export const JOINT_FIT_WEIGHTS: Record<string, number> = {
  nose: 0.5,
  left_eye: 0.25,
  right_eye: 0.25,
  left_ear: 0.25,
  right_ear: 0.25,
  left_shoulder: 2.0,
  right_shoulder: 2.0,
  left_elbow: 1.5,
  right_elbow: 1.5,
  left_wrist: 1.0,
  right_wrist: 1.0,
  left_hip: 0.2,
  right_hip: 0.2,
};
