export function toolResultReceipt(text: string): string {
  const lines = text.length === 0 ? 0 : text.split("\n").length;
  return `Returned tool output is provided in content (${text.length} characters, ${lines} lines).`;
}
