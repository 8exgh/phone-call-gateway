// The timeout is measured after playback. During a transfer, the relevant
// speaker can be several turns back (menu prompts, music, or key presses).
export function shouldCheckIn(turns: ReadonlyArray<{ role: string; text: string }>, checkIn: string): boolean {
  for (let index = turns.length - 1; index >= 0; index--) {
    const { role, text } = turns[index]!;
    const words = text.trim();
    if (!words) continue;
    if (role === 'agent') {
      if (words === checkIn || /^\[pressed /i.test(words)) return false;
      continue;
    }
    if (/^\[.*\]$|^(?:music|ringing|silence|beep)[.!]?$/i.test(words)) continue;
    return !/\b(?:please (?:stay on the line|wait|hold)|(?:can|could) you hold|on hold|hold (?:on|the line|please|a (?:moment|second))|(?:just )?(?:one|a) (?:moment|second)|(?:i.ll|let me|going to) (?:transfer|connect|put you through)|transferring|being transferred|press (?:one|two|\d+)|your call (?:is|will be))\b/i.test(words);
  }
  return false;
}
