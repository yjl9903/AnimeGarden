import { normalizeTitle } from './title';

export const BANGUMI_BANNED_FANSUBS = [
  'Kirara Fantasia', // RAWs 搬运组, 刷屏
  '沸班亚马制作组',
  'GMTeam' // 国漫
];

export const BANGUMI_BANNED_PUBLISHERS = [
  'Resona', // 国漫
  '百度云盘', // 国漫
  'Lanborey' // 国漫
];

/** Title terms are optional for resource queries, unlike subject indexing rules. */
type TitleFilter = {
  include?: string[];
  keywords?: string[];
  exclude?: string[];
};

/** Normalize once per query and omit groups that contain only whitespace. */
export function normalizeTitleFilter(filter: TitleFilter & { search?: string[] }): TitleFilter {
  const normalize = (terms?: string[]) => {
    const values = terms?.map((term) => normalizeTitle(term.trim()).toLowerCase()).filter(Boolean);
    return values?.length ? values : undefined;
  };

  return {
    // Saved collections and SDK callers may bypass URL parsing.
    include: filter.search?.length ? undefined : normalize(filter.include),
    keywords: normalize(filter.keywords),
    exclude: normalize(filter.exclude)
  };
}

/** Match normalized literal terms in the SDK and server cache using the same rules. */
export function makeTitleFilter({ include, keywords, exclude }: TitleFilter) {
  if (!include?.length && !keywords?.length && !exclude?.length) return undefined;

  return (resource: { title: string }) => {
    const title = normalizeTitle(resource.title).toLowerCase();
    return (
      (!include?.length || include.some((term) => title.includes(term))) &&
      (!keywords?.length || keywords.every((term) => title.includes(term))) &&
      (!exclude?.length || !exclude.some((term) => title.includes(term)))
    );
  };
}
