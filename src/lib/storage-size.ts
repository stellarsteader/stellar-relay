/** An exact small amount or a rounded large one, for used and allowed storage. */
export function storageSize(bytes: number) {
  if (bytes === 0) return "0 B";
  const gb = 1_000_000_000,
    mb = 1_000_000,
    kb = 1_000;
  const format = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (bytes >= gb) return `${format(bytes / gb)} GB`;
  if (bytes >= mb) return `${format(bytes / mb)} MB`;
  if (bytes >= kb) return `${format(bytes / kb)} KB`;
  return `${bytes} B`;
}
