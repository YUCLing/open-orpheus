/** Log file and record policies.
 *
 * These are source-code constants on purpose: log retention must not be
 * steerable from the environment. `maxRecordBytes` can be set to `0` to
 * disable the per-record drop cap entirely (the default keeps every record).
 */
export interface LogSinkLimits {
  /** Rotate `latest.ndjson` once it would grow past this size. */
  maxActiveBytes: number;
  /** Hard budget for every managed file in the log directory. */
  maxTotalBytes: number;
  /** Maximum number of closed archives kept. */
  maxArchives: number;
  /**
   * Optional per-record drop cap. `0` (the default) adds no lower cap; a
   * record larger than `maxActiveBytes` is still dropped whole.
   */
  maxRecordBytes: number;
  /** Records above this size are counted and reported in the sink summary. */
  largeRecordWarnBytes: number;
  /** How often the sink writes a summary for large/dropped records. */
  summaryIntervalMs: number;
}

export const DEFAULT_LOG_LIMITS: LogSinkLimits = {
  maxActiveBytes: 8 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxArchives: 5,
  maxRecordBytes: 0,
  largeRecordWarnBytes: 1024 * 1024,
  summaryIntervalMs: 60_000,
};
