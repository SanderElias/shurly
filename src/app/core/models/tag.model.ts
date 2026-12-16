export interface Tag {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly isCollection: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
  readonly descriptionUpdatedAt?: number;
  readonly descriptionPrevHash?: string;
}

export interface TagDraft {
  readonly label: string;
  readonly description: string;
  readonly isCollection: boolean;
}

export interface TagWithCount {
  readonly tag: Tag;
  readonly count: number;
}

export function normalizeTagLabel(raw: string): string {
  return raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ');
}

export function normalizeTagLookupKey(label: string): string {
  return normalizeTagLabel(label).toLowerCase();
}

export function parseTagLabelsInput(raw: string): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const part of raw.split(/[,;\n]+/)) {
    const cleaned = normalizeTagLabel(part);
    const key = cleaned.toLowerCase();
    if (cleaned.length > 0 && !seen.has(key)) {
      seen.add(key);
      labels.push(cleaned);
    }
  }
  return labels;
}
