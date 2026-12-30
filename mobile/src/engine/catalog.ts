// Public catalog facade re-exporting character and bundled job helpers.

export type {
  BundledCharacter,
  BundledGift,
  BundledGiftCategory,
  BundledGiftRarity,
  BundledJob,
  BundledJobCategory,
  BundledJobSlot,
  BundledWorld,
  CharacterFactEntry,
  PublicCatalog,
  ReadingEntry,
} from "./catalogTypes";

export {
  getBundledCharacter,
  getBundledGift,
  getBundledJob,
  getPublicCatalog,
  listBundledCharacters,
  listBundledJobs,
  setPublicCatalogForTest,
  toApiCharacter,
} from "./prompt/catalog";
