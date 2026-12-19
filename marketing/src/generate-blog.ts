#!/usr/bin/env tsx
// ============================================================
// "Stories from the San Juans" generator
// ============================================================
// Writes one long-form story about the mountains around
// Purgatory: outdoor adventure, beauty, local festivals, small
// towns, history and lore. Claude researches current facts with
// web search, the draft is saved for review, and the owners get a
// Telegram note.
//
// Usage:  npm run generate-blog                     (next topic due)
//         BLOG_TOPIC="Your own idea" npm run generate-blog
// Cron:   1st and 15th of each month (GitHub Actions)
// ============================================================

import Anthropic from "@anthropic-ai/sdk";
import { PROPERTY, BRAND_VOICE, PHOTO_LIBRARY, getCurrentSeason, getCurrentMonth } from "./config.js";
import { insertBlogPost, supabase } from "./supabase.js";
import { downloadPhoto } from "./photos.js";
import sharp from "sharp";

const anthropic = new Anthropic();
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

type Topic = {
  title: string;
  slug: string;
  angle: string; // what the story is about
  keywords: string;
  months: number[]; // months (1-12) when it is most timely to publish
  featuredImage: string;
};

// Seasonal rotation. Months are when the story is most useful to read,
// usually a few weeks ahead of the thing it describes.
const STORIES: Topic[] = [
  {
    title: "Silverton: Winter at the End of the Line",
    slug: "silverton-winter-end-of-the-line",
    angle: "The old mining town at the top of the railroad in its quiet season: history, the mines and saloons, Kendall Mountain, and what a winter visit feels like now",
    keywords: "Silverton Colorado winter, Silverton history, Kendall Mountain, San Juan mining towns",
    months: [12, 1, 2],
    featuredImage: "purgatory-winter-pines.jpg",
  },
  {
    title: "Ouray and the Ice: How a Gorge Became a Climbing Mecca",
    slug: "ouray-ice-park-story",
    angle: "Ouray, the 'Switzerland of America': the Ice Park, the Ouray Ice Festival, hot springs, and the town's Victorian history",
    keywords: "Ouray Ice Park, Ouray Ice Festival, Ouray hot springs, Switzerland of America",
    months: [12, 1],
    featuredImage: "waterfall-gorge.jpg",
  },
  {
    title: "Spring Skiing at Purgatory: Sunshine, Corn Snow and Closing Day",
    slug: "spring-skiing-purgatory-closing-day",
    angle: "Late-season skiing at Purgatory: corn snow, bluebird days, closing-day traditions, and spring in the valley",
    keywords: "spring skiing Purgatory, Purgatory closing day, Durango spring break, corn snow",
    months: [2, 3],
    featuredImage: "hero-mountain.jpg",
  },
  {
    title: "The Durango Bluegrass Meltdown and a Town That Loves Its Music",
    slug: "durango-bluegrass-meltdown",
    angle: "Durango's spring bluegrass festival, its history, and the town's live-music culture",
    keywords: "Durango Bluegrass Meltdown, Durango music festival, Durango in April",
    months: [3],
    featuredImage: "durango-downtown-main.jpg",
  },
  {
    title: "Racing the Train: The Legend of the Iron Horse Bicycle Classic",
    slug: "iron-horse-bicycle-classic-legend",
    angle: "How a bet between brothers about beating the train to Silverton became the Iron Horse, and what race weekend is like",
    keywords: "Iron Horse Bicycle Classic, Durango to Silverton bike race, Memorial Day Durango",
    months: [4, 5],
    featuredImage: "durango-downtown-main.jpg",
  },
  {
    title: "Mesa Verde: The Cliff Dwellings and the People Who Built Them",
    slug: "mesa-verde-cliff-dwellings-story",
    angle: "The Ancestral Puebloan story at Mesa Verde, how to visit respectfully, and the best tours and viewpoints",
    keywords: "Mesa Verde National Park, Cliff Palace, Ancestral Puebloans, Mesa Verde tours",
    months: [4, 5, 9],
    featuredImage: "mesa-verde-cliff-palace.jpg",
  },
  {
    title: "The Durango & Silverton: 140-Plus Years of Steam in the Animas Canyon",
    slug: "durango-silverton-railroad-history",
    angle: "The railroad that founded Durango, the silver it hauled, and riding it today",
    keywords: "Durango Silverton Narrow Gauge Railroad history, Animas River canyon train, Durango steam train",
    months: [5, 6],
    featuredImage: "durango-downtown-main.jpg",
  },
  {
    title: "The Million Dollar Highway: Lore and Legends of US-550",
    slug: "million-dollar-highway-lore",
    angle: "The road from Durango over Coal Bank, Molas and Red Mountain passes to Ouray: how it got its name, mining history, and how to drive it",
    keywords: "Million Dollar Highway, Red Mountain Pass, US 550 Colorado, San Juan Skyway",
    months: [6, 9],
    featuredImage: "engineer-mountain.jpg",
  },
  {
    title: "Wildflower Season in the San Juans",
    slug: "san-juan-wildflower-season",
    angle: "Peak wildflower season: where the columbine and paintbrush bloom, the best meadows near Purgatory and Silverton, and how to see them",
    keywords: "San Juan wildflowers, Colorado columbine, wildflower hikes Durango, Ice Lakes wildflowers",
    months: [6, 7],
    featuredImage: "wildflower-meadow-peaks.jpg",
  },
  {
    title: "Hardrock 100: The Wildest Footrace in the San Juans",
    slug: "hardrock-100-silverton-story",
    angle: "The Hardrock Hundred out of Silverton: its history, the course over 13,000-foot passes, kissing the Hardrock, and watching it as a spectator",
    keywords: "Hardrock 100, Silverton ultramarathon, Hardrock Hundred history",
    months: [6, 7],
    featuredImage: "ice-lakes-trail-alpine.jpg",
  },
  {
    title: "Ghost Towns of the San Juans: Animas Forks and the Alpine Loop",
    slug: "san-juan-ghost-towns-alpine-loop",
    angle: "Mining-era ghost towns on and around the Alpine Loop: what's left, the stories behind them, and how to visit",
    keywords: "Animas Forks ghost town, Alpine Loop Colorado, San Juan ghost towns",
    months: [7, 8],
    featuredImage: "alpine-valley.jpg",
  },
  {
    title: "When the Aspens Turn: Fall Color Around Purgatory",
    slug: "fall-colors-purgatory-aspens",
    angle: "Peak aspen season: the best drives and hikes for fall color near Purgatory and Durango, timing, and the science of the gold",
    keywords: "Durango fall colors, aspen leaves Colorado, San Juan Skyway fall, Purgatory fall",
    months: [8, 9],
    featuredImage: "alpenglow-sunset.jpg",
  },
  {
    title: "Dark Skies Over the San Juans",
    slug: "dark-skies-san-juans",
    angle: "Stargazing near Purgatory and Durango: dark-sky places, meteor showers, and the Milky Way above 8,000 feet",
    keywords: "Colorado stargazing, dark sky Durango, Milky Way San Juans, meteor shower Colorado",
    months: [7, 8, 10],
    featuredImage: "views-2.jpg",
  },
  {
    title: "Small Towns of the Southwest Corner: Mancos, Dolores and Rico",
    slug: "mancos-dolores-rico-small-towns",
    angle: "Three small towns west of Durango: ranching and railroad history, local food and art, and why they're worth a day",
    keywords: "Mancos Colorado, Dolores Colorado, Rico Colorado, Southwest Colorado small towns",
    months: [5, 10],
    featuredImage: "sunflowers-mountain-valley.jpg",
  },
  {
    title: "Opening Day at Purgatory and the Start of Winter in the San Juans",
    slug: "purgatory-opening-day-early-season",
    angle: "Early season at Purgatory: opening day, the first storms, holiday traditions in Durango, and the Polar Express train",
    keywords: "Purgatory opening day, early season skiing Colorado, Durango holidays",
    months: [10, 11],
    featuredImage: "purgatory-winter-pines.jpg",
  },
  {
    title: "Hot Springs of the San Juans: Where to Soak After a Ski Day",
    slug: "san-juan-hot-springs",
    angle: "The hot springs within reach of Purgatory and Durango, their history and lore, and how to fit a soak into a ski trip",
    keywords: "Durango hot springs, Pagosa Springs, Ouray hot springs, Colorado hot springs skiing",
    months: [11, 12, 1],
    featuredImage: "waterfall.jpg",
  },
];

const IMAGES: string[] = [...PHOTO_LIBRARY.mountains, ...PHOTO_LIBRARY.lakes, ...PHOTO_LIBRARY.trails, ...PHOTO_LIBRARY.durango, ...PHOTO_LIBRARY.exterior];

async function writtenSlugs(): Promise<Set<string>> {
  const { data, error } = await supabase.from("blog_posts").select("slug");
  if (error) throw new Error(`Could not read blog_posts: ${error.message}`);
  return new Set((data || []).map((r: { slug: string }) => r.slug));
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
}

// The next unwritten story that is timely this month or next; otherwise any unwritten one.
function pickTopic(done: Set<string>): Topic | null {
  const m = new Date().getMonth() + 1;
  const next = (m % 12) + 1;
  const open = STORIES.filter((t) => !done.has(t.slug));
  return open.find((t) => t.months.includes(m)) || open.find((t) => t.months.includes(next)) || open[0] || null;
}

function systemPrompt(): string {
  return `You write "Stories from the San Juans," the long-form story section of the website for ${PROPERTY.name}, a four-bedroom vacation home that sleeps 10, across from Purgatory Resort near Durango, Colorado (${PROPERTY.website}).

Stories cover mountain adventure, the beauty of the San Juan Mountains, local festivals, the small towns, and local history and lore. They read like a knowledgeable friend who lives here telling a good story, not like a brochure.

Voice: ${BRAND_VOICE.tone.join(". ")}.
Avoid: ${BRAND_VOICE.doNot.join(". ")}.

Accuracy rules (most important):
- Use web search to check every date, schedule, price, name and statistic you include. Prefer official sources (event organizers, the town, the railroad, the National Park Service, the resort) and the local paper.
- Only state a specific date or number if you found it in a source during this session. If the next edition's dates aren't published yet, say so and point readers to the official site.
- Tell history and legends as they are told locally ("the story goes...") and don't invent quotes, people or anecdotes.
- Don't copy sentences from sources. Write everything in your own words.

House rules for the copy:
- Call the house "Purgatory Townhouse". Never give its street address.
- It is across from Purgatory Resort with a free on-demand ski shuttle; never call it ski-in/ski-out.
- End with a short, warm paragraph about staying at the house, mentioning that booking directly through the website costs 15% less than the same nights on Airbnb. Don't quote nightly prices.
- Never recommend competing lodging.

Format:
- Markdown, 1,100 to 1,600 words. Start with "## <title>", use ### subheadings, and include a short practical section (dates, tips, how to get there) where it fits.
- Include 2 or 3 images as ![alt text](/images/<file>) using only these files: ${IMAGES.join(", ")}. Use each file at most once and pick ones that fit the section.
- Link to official sites with normal markdown links.

Output the finished story between <story> and </story>, then on its own line:
EXCERPT_JSON: {"excerpt": "1-2 sentences under 160 characters", "keywords": "comma-separated SEO keywords"}`;
}

async function writeStory(t: Topic) {
  const today = new Date().toISOString().slice(0, 10);
  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 8000,
    system: systemPrompt(),
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 } as any],
    messages: [
      {
        role: "user",
        content: `Today is ${today} (${getCurrentMonth()}, ${getCurrentSeason()} season).

Write this story:
Title: ${t.title}
What it's about: ${t.angle}
Search keywords to work in naturally: ${t.keywords}

Research current details first, then write.`,
      },
    ],
  });

  const text = response.content
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("");
  const story = text.match(/<story>([\s\S]*?)<\/story>/)?.[1]?.trim();
  if (!story || story.length < 2000) throw new Error(`No usable story in the response (stop: ${response.stop_reason})`);

  let excerpt = t.angle.slice(0, 155);
  let keywords = t.keywords;
  const meta = text.match(/EXCERPT_JSON:\s*({.*})/);
  if (meta) {
    try {
      const j = JSON.parse(meta[1]);
      excerpt = j.excerpt || excerpt;
      keywords = j.keywords || keywords;
    } catch { /* keep defaults */ }
  }

  // Drop any image the model invented (only files we actually host may appear).
  const content = story.replace(/!\[([^\]]*)\]\(([^)]+)\)\n?/g, (m, _alt, src) =>
    IMAGES.includes(String(src).replace(/^\/images\//, "")) ? m : ""
  );
  return { content, excerpt, keywords };
}

async function notifyOwners(title: string, slug: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return;
  const text = `📝 New story draft: "${title}"\nReview and publish it at ${PROPERTY.website.replace(/\/$/, "")}/admin/blog\n(It goes live at /blog/${slug} once published.)`;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
  }).catch((e) => console.warn("Telegram note failed:", e));
}

// Pick the story's picture. The topic's own image is used unless a recent story already
// has it; then a fresh in-season photo from the Drive library is used instead, copied
// into the public bucket so the site can show it.
async function chooseFeaturedImage(topic: Topic): Promise<string> {
  const { data: recent } = await supabase
    .from("blog_posts")
    .select("featured_image")
    .order("created_at", { ascending: false })
    .limit(8);
  const recentImages = (recent ?? []).map((r: { featured_image: string | null }) => r.featured_image || "");
  const lastThree = recentImages.slice(0, 3);
  if (!lastThree.includes(topic.featuredImage)) return topic.featuredImage;

  try {
    const season = getCurrentSeason();
    const { data: photos } = await supabase
      .from("photo_library")
      .select("id, storage_path, width, height, quality, season, subject")
      .eq("status", "ready")
      .eq("recognizable_people", false)
      .in("season", [season, "any"])
      .gte("quality", 7);
    const fresh = (photos ?? [])
      .filter((p: any) => (p.width ?? 0) >= (p.height ?? 0)) // landscape only
      .filter((p: any) => !recentImages.some((u) => u.includes(p.id)))
      .sort((a: any, b: any) => (b.quality ?? 0) - (a.quality ?? 0));
    const pick = fresh[0] as { id: string; storage_path: string; subject: string } | undefined;
    if (!pick) {
      console.log(`No unused ${season} library photo; keeping ${topic.featuredImage}.`);
      return topic.featuredImage;
    }
    const jpg = await sharp(await downloadPhoto(pick.storage_path))
      .resize({ width: 2000, withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    const path = `blog/${pick.id}.jpg`;
    const { error } = await supabase.storage.from("social-uploads").upload(path, jpg, { contentType: "image/jpeg", upsert: true });
    if (error) throw new Error(error.message);
    const { data: pub } = supabase.storage.from("social-uploads").getPublicUrl(path);
    console.log(`Featured image: library photo (${pick.subject}).`);
    return pub.publicUrl;
  } catch (e) {
    console.warn("Library photo failed, keeping the topic image:", e);
    return topic.featuredImage;
  }
}

async function main() {
  console.log("=== Stories from the San Juans ===");
  const done = await writtenSlugs();

  let topic: Topic | null;
  const custom = process.env.BLOG_TOPIC?.trim();
  if (custom) {
    topic = {
      title: custom,
      slug: slugify(custom),
      angle: process.env.BLOG_ANGLE?.trim() || custom,
      keywords: process.env.BLOG_KEYWORDS?.trim() || custom,
      months: [],
      featuredImage: process.env.BLOG_IMAGE?.trim() || "hero-mountain.jpg",
    };
    if (done.has(topic.slug)) topic.slug = `${topic.slug}-${new Date().getFullYear()}`;
  } else {
    topic = pickTopic(done);
  }
  if (!topic) {
    console.log("Every story on the list has been written. Add new topics to STORIES.");
    return;
  }

  console.log(`Topic: ${topic.title} (${topic.slug})`);
  const { content, excerpt, keywords } = await writeStory(topic);
  const featuredImage = await chooseFeaturedImage(topic);
  const saved = await insertBlogPost({
    title: topic.title,
    slug: topic.slug,
    content,
    excerpt,
    seo_keywords: keywords,
    featured_image: featuredImage,
    status: "draft",
  });
  console.log(`Saved draft ${(saved as any).id}: ${content.length} characters`);
  await notifyOwners(topic.title, topic.slug);
}

main().catch((err) => {
  console.error("Story generation failed:", err);
  process.exit(1);
});
