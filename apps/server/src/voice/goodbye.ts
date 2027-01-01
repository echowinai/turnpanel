/** Deliberately whole utterances only. Never match a phrase inside another request. */
export function endsVoice(raw: string): boolean {
  if (raw.length > 180 || /["“”‘`]|(?:^|\s)'|'(?:$|\s)/u.test(raw)) return false;
  if (
    /^(?:that's all for (?:now|today)|i'm done (?:talking|with voice)|we're done (?:talking|here))[.! ]*$/i.test(
      raw.trim(),
    )
  )
    return true;
  const text = raw
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[,.?!:;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(
      /^(?:(?:okay|ok|alright|all right|well|hey|director|thanks|thank you|please|that's all|that is all) )+/,
      "",
    )
    .replace(/(?: (?:now|please|director|thanks|thank you|for now|for today|that's all))+$/, "");
  if (
    /^(?:good[ -]?bye|bye(?:[ -]bye)?|see you(?: later| tomorrow| soon)?|talk to you later|good night|goodnight|talk to you soon|catch you later|i'm done talking|we're done here)$/.test(
      text,
    )
  )
    return true;
  const command = text.replace(
    /^(?:(?:can|could|would|will) you |let's |i (?:want|would like) to |i'd like to )?(?:please )?/,
    "",
  );
  return /^(?:(?:end|stop|close|exit|leave|disconnect|turn off) (?:(?:the|our|this|my) )?(?:voice(?: (?:mode|chat|session|call|conversation))?|call|microphone|mic|conversation)|stop listening|hang up(?: the call)?|switch (?:back )?to text)$/.test(
    command,
  );
}
