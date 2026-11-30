/**
 * @file
 * How fast a link's dashes move on the network map: relative to the
 * busiest link on the map, so the eye can rank links against each other.
 * Width already says how busy a link is on an absolute scale; speed says
 * how busy it is next to the others.
 *
 * A handful of steps rather than a smooth scale. Speeds a step apart are
 * easy to tell apart and nearby ones aren't, and a link only changes
 * speed when it changes step: a browser that's given a new duration
 * mid-animation jumps the dashes, which every ten-second refresh would
 * otherwise do to every link.
 */

// One cycle of the dash pattern, in seconds, from the quietest step to
// the busiest. Below about half a second the dashes blur rather than move
export const PACES = [4, 2.6, 1.7, 1.1, 0.6] as const;

/**
 * How long one cycle of a link's dashes takes.
 *
 * @param perSecond the link's rate
 * @param busiest the busiest link's rate on the map
 * @returns seconds, one of PACES
 */
export function pace(perSecond: number, busiest: number): number {
  if (!(busiest > 0) || !(perSecond > 0)) return PACES[0];
  // On a log scale, as rates run from a trickle to thousands
  const share = Math.min(1, Math.log1p(perSecond) / Math.log1p(busiest));
  return PACES[Math.min(PACES.length - 1, Math.floor(share * PACES.length))]!;
}
