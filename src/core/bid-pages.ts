// The wallet scan needs complete bid pages; escrow's amount lookup can stop at its match.
export const bidPageArgs = (taskId: string, cursor: string | null) =>
  ["task", "bids", "--limit=100", ...(cursor === null ? [] : [`--cursor=${cursor}`]), "--", taskId];
