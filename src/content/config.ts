import { defineCollection, z } from 'astro:content';

const writings = defineCollection({
  type: 'content',
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    draft: z.boolean().optional().default(false),
    description: z.string().optional(),
  }),
});

// Notes: the real rules live in src/lib/notes-core.mjs (validateNote), shared
// with the admin and the publish Function; src/lib/notes.ts runs them at build
// time. This schema only types the fields.
const img = z.object({ src: z.string(), alt: z.string().optional(), caption: z.string().optional(), w: z.number(), h: z.number() });
const notes = defineCollection({
  type: 'content',
  schema: z.object({
    title: z.string(),
    date: z.string(),
    topics: z.array(z.string()).optional(),
    link: z.object({ url: z.string(), title: z.string().optional(), site: z.string().optional(), image: z.string().optional(), w: z.number().optional(), h: z.number().optional() }).optional(),
    quote: z.object({ text: z.string(), by: z.string().optional(), url: z.string().optional() }).optional(),
    images: z.array(img).optional(),
    syndication: z.object({ linkedin: z.string().optional(), x: z.string().optional() }).optional(),
    origin: z.object({ site: z.string().optional(), url: z.string() }).optional(),
  }),
});

export const collections = { writings, notes };
