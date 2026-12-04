export const CHARACTER_FACES = {
  round: { label: "圆润", path: "M29 35 Q30 21 50 20 Q70 21 71 35 L68 58 Q64 74 50 77 Q36 74 32 58Z" },
  oval: { label: "鹅蛋", path: "M31 32 Q35 19 50 19 Q65 19 69 32 L66 59 Q62 75 50 78 Q38 75 34 59Z" },
  angular: { label: "方圆", path: "M31 28 Q36 21 50 21 Q64 21 69 28 L68 57 Q64 70 50 77 Q36 70 32 57Z" },
};

export const CHARACTER_HAIR = {
  fringe: { label: "齐刘海", path: "M27 39 Q24 11 50 11 Q77 11 73 40 L65 31 L61 39 L55 29 L48 40 L41 29 L34 40Z" },
  side: { label: "侧分", path: "M27 40 Q24 10 51 11 Q77 12 73 39 L67 31 Q61 23 49 24 Q39 25 33 42Z" },
  curls: { label: "卷发", path: "M25 40 Q21 28 29 23 Q27 11 40 12 Q47 5 55 12 Q68 8 70 20 Q81 25 74 40 L67 34 Q63 22 50 22 Q37 22 33 35Z" },
  short: { label: "短发", path: "M29 39 Q23 13 50 12 Q77 13 71 40 L66 31 L59 26 L54 34 L48 25 L40 34 L34 31Z" },
};

export function renderCharacterPreview(face = "round", hair = "fringe", hairColor = "#574237") {
  const faceStyle = CHARACTER_FACES[face] ?? CHARACTER_FACES.round;
  const hairStyle = CHARACTER_HAIR[hair] ?? CHARACTER_HAIR.fringe;
  const color = /^#[0-9a-f]{6}$/iu.test(hairColor) ? hairColor : "#574237";

  return `<svg viewBox="0 0 100 100" role="img" aria-label="预制角色预览"><path d="M16 103 Q20 79 38 73 L50 83 L62 73 Q80 79 84 103" fill="#83b891"/><path d="M38 69 L38 82 L50 89 L62 82 L62 69" fill="#f2bf9e"/><path d="${faceStyle.path}" fill="#ffd9bd" stroke="#80604d" stroke-width="1.5"/><path d="${hairStyle.path}" fill="${color}" stroke="#49372f" stroke-width="1.5" stroke-linejoin="round"/><ellipse cx="41" cy="49" rx="2.1" ry="2.8" fill="#47372f"/><ellipse cx="59" cy="49" rx="2.1" ry="2.8" fill="#47372f"/><path d="M45 61 Q50 65 55 61" fill="none" stroke="#aa655c" stroke-width="1.8" stroke-linecap="round"/></svg>`;
}
