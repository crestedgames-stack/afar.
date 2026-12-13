export const QUESTIONS: readonly string[] = freezeQuestions([
  "Do you like anime? If so, what's one you'd recommend?",
  "Do you prefer PC gaming or console gaming?",
  "What's your favorite social media app right now?",
  "What's a funny story or mildly embarrassing moment you can laugh about now?",
  "What song have you had on repeat lately?",
  "What's a movie you can rewatch without getting tired of it?",
  "If you could visit one city for a long weekend, where would you go?",
  "What's a food you could happily eat every week?",
  "What's a small thing that made your day better recently?",
  "Do you have a weird talent or harmless party trick?",
  "What's a harmless opinion you'll gently defend?",
  "Are you a morning person, or does your day start later?",
  "What's the best meal you've had in the last month?",
  "What are you watching these days, if anything?",
  "Do you focus better with music on, or do you need quiet?",
  "What's a place where you live that you'd tell a visitor about?",
  "What's something you learned recently that stuck with you?",
  "Coffee, tea, or neither?",
  "What hobby did you start that surprised you?",
  "What's the last thing you read and actually liked?",
  "Do you prefer cities, small towns, or being out in nature?",
  "What's a comfort show you put on when you want something familiar?",
  "What skill would you like to be casually good at?",
  "Are you someone who plans ahead, or do you figure it out as you go?",
  "What food from where you live should a visitor try?",
  "What's the best live event you've been to?",
  "Do you like cooking, or is food mostly takeout or restaurants?",
  "What song puts you in a good mood almost every time?",
  "What's something ordinary that you find oddly satisfying?",
  "If you had a free afternoon and no errands, what would you do with it?",
  "What game have you been playing lately, if any?",
  "Do you prefer single-player games or playing with other people?",
  "What game world would you actually want to spend a day in?",
  "What internet rabbit hole did you fall into recently?",
  "Do you watch more videos, or do you mostly read?",
  "What's a meme or joke that still makes you laugh?",
  "What movie from the last few years do you think more people should see?",
  "Are you into podcasts, or do you usually skip them?",
  "What fictional character do you think you'd get along with?",
  "What game would you recommend to someone who rarely plays?",
  "What musician or band do you think is underrated?",
  "Do you follow a sport, esports, or neither?",
  "What creator or channel do you genuinely like?",
  "What's the last song you recommended to someone else?",
  "Do you prefer watching with subtitles on or off?",
  "What book, comic, or manga would you hand to a friend?",
  "What app do you open more often than you mean to?",
  "What soundtrack do you listen to even apart from the movie or game?",
  "What's a piece of internet culture you remember from when it was new?",
  "Would you rather play a board game, a video game, or a sport this weekend?",
  "Would you rather remember everything clearly or be able to forget things on purpose?",
  "If you could wake up fluent in a new language, which one would you pick?",
  "Would you rather live beside the ocean or in the mountains?",
  "If you could have dinner with one person from history, who would you choose?",
  "Would you rather always arrive a little early or always arrive a little late?",
  "If you had to teach a short class on something you know, what would it be?",
  "Would you rather explore space or the deep ocean?",
  "If this week had a theme song, what would it be?",
  "Would you rather have a small home in a city you love or a big home somewhere quiet?",
  "If you could play one instrument well tomorrow, which would you choose?",
  "Would you rather spend a day in the past or see one ordinary day a hundred years from now?",
  "If you had one extra hour every day, what would you use it for?",
  "Would you rather only eat your favorite food forever or never have it again?",
  "If you opened a tiny shop, what would you sell?",
  "Would you rather talk with animals or speak every human language?",
  "If you could learn the answer to one mystery, what would you ask?",
  "Would you rather undo one decision or pause one really good day?",
  "If you designed a board game, what would it be about?",
  "Would you rather travel slowly for a year or see as much as you can in a month?",
  "If you could bring one discontinued snack back, what would it be?",
  "Would you rather always know the exact time or never worry about charging a device?",
  "If you wrote a short story tonight, what would it be about?",
  "Would you rather have a great view or a great kitchen?",
  "What question do you wish people asked each other more often?",
  "If you could try a different job for one day, which job would you pick?",
  "What's a thought that shows up when you're awake too late at night?",
  "Are you a notes-app person, a paper notebook person, or neither?",
  "What's the most useful thing the internet has taught you?",
  "What's a smell, sound, or season that you really like?",
  "Would you rather have a robot do your chores or shorten your commute?",
]);

function freezeQuestions(questions: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const question of questions) {
    if (!question || question.trim() !== question) {
      throw new Error("Icebreaker questions must be non-empty trimmed text");
    }
    if (seen.has(question)) throw new Error(`Duplicate icebreaker: ${question}`);
    seen.add(question);
  }
  return questions;
}

function indexFor(random: () => number, length: number): number {
  if (length <= 1) return 0;
  const sample = random();
  if (!Number.isFinite(sample)) return 0;
  const scaled = Math.floor(sample * length);
  if (scaled <= 0) return 0;
  if (scaled >= length) return length - 1;
  return scaled;
}

/**
 * Picks a question this room has not used yet.
 * When the deck is exhausted, the used set resets and the question just shown is skipped.
 */
export function pickIcebreaker(
  used: ReadonlySet<string>,
  previous: string | null,
  random: () => number = Math.random,
): { text: string; used: Set<string> } {
  let pool = QUESTIONS.filter((question) => !used.has(question));
  let nextUsed = new Set(used);
  if (pool.length === 0) {
    nextUsed = new Set<string>();
    pool = QUESTIONS.filter((question) => question !== previous);
    if (pool.length === 0) pool = [...QUESTIONS];
  }
  const text = pool[indexFor(random, pool.length)] ?? pool[0] ?? "";
  nextUsed.add(text);
  return { text, used: nextUsed };
}
