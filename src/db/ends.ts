/** Why a worker ended by itself, told to the program that started it by the exit code. Any other end is a death. */
export const ENDS = {
  /** The file is not ours to write: a newer CodeBurn has it, it may not be written, or it is another program's. */
  never: 0,
  /** Another worker holds the lock. */
  busy: 75,
  /** Switched off or given up. The switch says when another one may start. */
  switched: 76,
  /** Something that can pass: no space, told to stop, another state than a new process sees. */
  later: 77,
} as const
export type End = (typeof ENDS)[keyof typeof ENDS]

/** Another program holds the session cache, or took it over. Nothing was written, and a later try finds it free. */
export class CacheLockLostError extends Error {}
/** How the process of a full pass says so. */
export const CACHE_HELD = 75
