let running = 0

/** How many copies of Library clips to another folder are going on: a quit would leave a cut-off file behind (BUG-236). */
export function libraryExportsRunning(): number {
  return running
}

export async function whileExporting<T>(work: () => Promise<T>): Promise<T> {
  running += 1
  try { return await work() } finally { running -= 1 }
}
