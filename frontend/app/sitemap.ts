import { MetadataRoute } from 'next'
import { fetchComics } from '../lib/api-client'

export const dynamic = 'force-dynamic'

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = 'https://comicarchive.vercel.app'
  
  // Base sitemap entries
  const entries: MetadataRoute.Sitemap = [
    {
      url: baseUrl,
      lastModified: new Date(),
      changeFrequency: 'daily',
      priority: 1,
    },
  ]

  try {
    const comicEntries: MetadataRoute.Sitemap = [];
    let page = 1;
    while (true) {
      const { comics, total } = await fetchComics(undefined, page, 100);
      for (const comic of comics) {
        comicEntries.push({
          url: `${baseUrl}/comic/${comic.slug}`,
          lastModified: new Date(),
          changeFrequency: 'monthly',
          priority: 0.8,
        });
      }
      if (comicEntries.length >= total || comics.length === 0) break;
      page++;
    }
    
    return [...entries, ...comicEntries]
  } catch (error) {
    console.error("Error generating sitemap:", error)
    return entries
  }
}
