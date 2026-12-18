import type { InventoryEntry } from "./types.js";
import { codePointsOf } from "./types.js";

/**
 * Small, reviewed seed inventory used to exercise the data model.
 * This is intentionally NOT the complete IPA or extIPA inventory.
 * Add entries only after checking the authoritative chart/publication and
 * recording a precise provenance locator.
 */
const ipaBaseSymbols = [
  ["ipa.p", "p", "voiceless bilabial plosive"],
  ["ipa.b", "b", "voiced bilabial plosive"],
  ["ipa.t", "t", "voiceless alveolar plosive"],
  ["ipa.d", "d", "voiced alveolar plosive"],
  ["ipa.k", "k", "voiceless velar plosive"],
  ["ipa.a", "a", "open front unrounded vowel"],
  ["ipa.i", "i", "close front unrounded vowel"],
  ["ipa.u", "u", "close back rounded vowel"]
] as const;

export const INITIAL_INVENTORY: readonly InventoryEntry[] = ipaBaseSymbols.map(
  ([id, sequence, label]): InventoryEntry => ({
    id,
    sequence,
    system: "ipa",
    kind: "base-symbol",
    label,
    codePoints: codePointsOf(sequence),
    provenance: {
      sourceIds: ["ipa-chart"],
      locator: "Pulmonic consonants / Vowels chart",
      status: "partially-verified",
      note: "Seed entries for implementation; verify labels and expand coverage against the current official chart."
    }
  })
);
