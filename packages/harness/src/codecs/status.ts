/** Whether a request refused with this HTTP status may succeed if sent again later. */
export const isRetryableStatus = (status: number) =>
  status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
