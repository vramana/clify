/** Docker's memory format (units.RAMInBytes): binary multipliers, optional "i" and "b". */
const memoryPattern = /^(\d+(?:\.\d+)?) ?([kmgtp])?i?b?$/i;
const multipliers: Readonly<Record<string, number>> = {
  "": 1,
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
  t: 1024 ** 4,
  p: 1024 ** 5,
};

/** Docker's smallest accepted container memory limit. */
export const MIN_MEMORY_MB = 6;

/** "512m" -> 512, "1g" -> 1024, "1.5g" -> 1536. Undefined when the format is wrong. */
export const parseMemoryMb = (text: string): number | undefined => {
  const match = memoryPattern.exec(text.trim());
  if (match === null) return undefined;
  const unit = (match[2] ?? "").toLowerCase();
  const bytes = Number(match[1]) * (multipliers[unit] ?? 1);
  return Math.floor(bytes / 1024 ** 2);
};

/** Docker `--cpus`: "1.5" -> 1.5. "0" means no limit. */
export const parseCpus = (text: string): number | undefined => {
  if (!/^\d+(\.\d+)?$/.test(text.trim())) return undefined;
  return Number(text);
};
