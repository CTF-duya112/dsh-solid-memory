// 中英文混合分词：CJK 按二元组切分，拉丁/数字按词切分。
// 供 FTS5 unicode61 索引和查询共用，避免中文整句被当成一个 token。

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const WORD_RE = /[a-z0-9][a-z0-9_.-]*/g;

const STOP_BIGRAMS = new Set([
  '你好', '您好', '帮我', '帮忙', '请问', '一下', '什么', '怎么', '为什', '为么',
  '这个', '那个', '这些', '那些', '就是', '还是', '然后', '现在', '可以', '可能',
  '我们', '你们', '他们', '我的', '你的', '是否', '关于', '进行', '需要', '问题',
  '知道', '看看', '一个', '这种', '那种', '怎样', '如何', '是不', '不是', '能不',
  '有没', '之后', '之前', '起来', '出来', '东西', '事情', '麻烦', '谢谢', '告诉',
  '觉得', '应该', '已经', '因为', '所以', '但是', '如果', '或者', '而且', '以及',
  '还有', '没有', '自己', '这样', '那样', '时候', '这里', '那里', '哪些', '哪个',
  '多少', '为什么', '怎么样', '是不是', '有没有', '能不能', '行不行', '好不好',
]);

const STOP_CHARS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '是', '在', '有', '和', '与',
  '及', '我', '你', '他', '她', '它', '们', '这', '那', '请', '帮', '要', '给', '把',
  '被', '就', '都', '也', '很', '太', '还', '又', '再', '个', '一', '下', '上', '里',
  '中', '么', '得', '着', '过', '地', '不', '能', '会', '可', '来', '去', '说', '看',
]);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had', 'are',
  'was', 'were', 'you', 'your', 'our', 'not', 'but', 'can', 'could', 'should',
  'would', 'please', 'help', 'need', 'want', 'about', 'into', 'how', 'what', 'why',
  'when', 'where', 'which', 'who', 'will', 'just', 'let', 'lets', 'tell', 'know',
  'check', 'checking', 'problem', 'question', 'questions', 'thing', 'things', 'some',
  'any', 'all', 'etc', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of',
  'in', 'on', 'at', 'by', 'as', 'or', 'an', 'it', 'its', 'me', 'my', 'we', 'he', 'she',
  'they', 'them', 'do', 'does', 'did', 'if', 'then', 'than', 'so', 'such', 'there',
  'here', 'up', 'out', 'off', 'over', 'under', 'again', 'more', 'most', 'other',
]);

function normalize(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase();
}

/** 索引用：保留所有二元组和词，避免内容里的单个字查不到。 */
export function tokensForIndex(text) {
  const s = normalize(text);
  const out = new Set();
  for (const run of s.match(CJK_RUN_RE) ?? []) {
    if (run.length === 1) {
      out.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
  }
  for (const w of s.match(WORD_RE) ?? []) {
    if (w.length >= 2) out.add(w);
  }
  return [...out];
}

/** 查询用：过滤常见停用词，减少“帮我/一下/什么”之类噪声召回。 */
export function tokensForQuery(text) {
  const s = normalize(text);
  const out = new Set();
  for (const run of s.match(CJK_RUN_RE) ?? []) {
    if (run.length === 1) {
      if (!STOP_CHARS.has(run)) out.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (STOP_BIGRAMS.has(bg)) continue;
      if (STOP_CHARS.has(bg[0]) && STOP_CHARS.has(bg[1])) continue;
      out.add(bg);
    }
  }
  for (const w of s.match(WORD_RE) ?? []) {
    if (w.length >= 2 && !STOP_WORDS.has(w)) out.add(w);
  }
  return [...out];
}

export function tokenizeDebug(text) {
  return { index: tokensForIndex(text), query: tokensForQuery(text) };
}
