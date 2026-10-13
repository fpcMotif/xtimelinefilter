import * as stylex from "@stylexjs/stylex";

const rise = stylex.keyframes({
  from: { opacity: 0, translate: "0 8px" },
});

const pop = stylex.keyframes({
  from: { opacity: 0, scale: "0.97" },
});

const fade = stylex.keyframes({
  from: { opacity: 0 },
});

export const motion = stylex.defineVars({ rise, pop, fade });
