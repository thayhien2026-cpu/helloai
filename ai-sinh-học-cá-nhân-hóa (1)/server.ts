import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

const THEORY_INDEX_URLS: Record<'10' | '12', string> = {
  '10': 'https://www.thayhienedu.com/2026/09/ly-thuyet-sinh-hoc-10-moi-thong-nhat-1.html',
  '12': 'https://www.thayhienedu.com/2026/02/ly-thuyet-sinh-hoc-12-ket-noi-tri-thuc.html',
};

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

interface IndexLessonLink {
  href: string;
  title: string;
  lessonNumber: number | null;
}

interface TheorySection {
  heading: string;
  points: string[];
}

export interface ParsedLessonTheory {
  found: boolean;
  grade: '10' | '11' | '12' | null;
  indexUrl: string | null;
  sourceUrl: string | null;
  lessonTitle: string;
  sections: TheorySection[];
  summary: string[];
  fullText: string;
  suggestedQuestions: string[];
}

const indexCache = new Map<string, { fetchedAt: number; links: IndexLessonLink[] }>();
const lessonCache = new Map<string, { fetchedAt: number; theory: ParsedLessonTheory }>();

const getGeminiClient = () => {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || '';
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
};

const normalizeVi = (text: string): string => {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const decodeHtmlEntities = (text: string): string => {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&rarr;/gi, '→')
    .replace(/&larr;/gi, '←')
    .replace(/&plusmn;/gi, '±')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
};

const extractPostBodyHtml = (html: string): string => {
  let attrIdx = html.indexOf("id='post-body'");
  if (attrIdx === -1) attrIdx = html.indexOf('id="post-body"');
  if (attrIdx === -1) attrIdx = html.indexOf("class='post-body");
  if (attrIdx === -1) attrIdx = html.indexOf('class="post-body');
  if (attrIdx === -1) return '';

  const contentStart = html.indexOf('>', attrIdx);
  if (contentStart === -1) return '';

  let endIdx = html.indexOf("class='post-footer'", contentStart);
  if (endIdx === -1) endIdx = html.indexOf('class="post-footer"', contentStart);
  if (endIdx === -1) endIdx = html.indexOf("id='comments'", contentStart);
  if (endIdx === -1) endIdx = html.indexOf('id="comments"', contentStart);

  return endIdx > contentStart
    ? html.slice(contentStart + 1, endIdx)
    : html.slice(contentStart + 1, contentStart + 65000);
};

const extractLessonNumber = (text: string): number | null => {
  const m = normalizeVi(text).match(/\bbai\s*(\d+)\b/);
  return m ? Number(m[1]) : null;
};

const fetchIndexLinks = async (grade: '10' | '12'): Promise<IndexLessonLink[]> => {
  const url = THEORY_INDEX_URLS[grade];
  const cached = indexCache.get(url);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.links;
  }

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; BioLMS/1.0)',
      'Accept': 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} when fetching ${url}`);
  }
  const html = await response.text();
  const body = extractPostBodyHtml(html);

  const seen = new Set<string>();
  const links: IndexLessonLink[] = [];
  const anchorRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchorRegex.exec(body)) !== null) {
    const href = match[1].trim();
    const rawTitle = decodeHtmlEntities(
      match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    );
    if (!href || !rawTitle || seen.has(href)) continue;
    if (/thayhienedu\.com/i.test(href) && /\bbài\s*\d+/i.test(rawTitle)) {
      seen.add(href);
      links.push({
        href,
        title: rawTitle.replace(/\s+/g, ' ').trim(),
        lessonNumber: extractLessonNumber(rawTitle),
      });
    }
  }

  indexCache.set(url, { fetchedAt: Date.now(), links });
  return links;
};

const detectGradeForQuery = (gradeHint?: string, lessonName?: string, examTitle?: string): '10' | '11' | '12' | null => {
  const hint = normalizeVi(gradeHint || '');
  if (/\b10\b|^10/.test(hint) || hint.includes('lop 10') || hint.includes('sinh 10') || hint.includes('khoi 10')) return '10';
  if (/\b12\b|^12/.test(hint) || hint.includes('lop 12') || hint.includes('sinh 12') || hint.includes('khoi 12')) return '12';
  if (/\b11\b|^11/.test(hint) || hint.includes('lop 11') || hint.includes('sinh 11') || hint.includes('khoi 11')) return '11';

  const combined = normalizeVi(`${lessonName || ''} ${examTitle || ''}`);
  if (combined.includes('lop 10') || combined.includes('sinh 10') || combined.includes('sh10')) return '10';
  if (combined.includes('lop 12') || combined.includes('sinh 12') || combined.includes('sh12')) return '12';
  if (combined.includes('lop 11') || combined.includes('sinh 11') || combined.includes('sh11')) return '11';

  // Heuristic topics fallback if grade hint wasn't explicit
  if (
    combined.includes('te bao nhan so') ||
    combined.includes('te bao nhan thuc') ||
    combined.includes('cap do to chuc') ||
    combined.includes('phan tu sinh hoc') ||
    combined.includes('nguyen phan') ||
    combined.includes('giam phan') ||
    combined.includes('vi sinh vat') ||
    combined.includes('truyen tin te bao') ||
    combined.includes('chuyen hoa vat chat va nang luong trong te bao')
  ) {
    return '10';
  }

  if (
    combined.includes('tai ban dna') ||
    combined.includes('he gene') ||
    combined.includes('dieu hoa bieu hien gene') ||
    combined.includes('dot bien gene') ||
    combined.includes('nhiem sac the') ||
    combined.includes('mendel') ||
    combined.includes('hoan vi gene') ||
    combined.includes('tien hoa') ||
    combined.includes('quan the') ||
    combined.includes('quan xa') ||
    combined.includes('he sinh thai')
  ) {
    return '12';
  }

  return null;
};

const STOP_WORDS = new Set([
  'bai', 'sinh', 'hoc', 'lop', 'khoi', 'de', 'kiem', 'tra', 'danh', 'gia',
  'on', 'tap', 'chuong', 'chu', 'va', 'cua', 'cac', 'nhung', 've', 'mot',
  'so', 'the', 'theo', 'sgk', 'ket', 'noi', 'tri', 'thuc', 'chinh', 'thuc',
  'phan', 'tich', 'nang', 'luc', 'cuoc', 'song'
]);

const scoreLessonMatch = (queryText: string, link: IndexLessonLink): number => {
  const normQuery = normalizeVi(queryText);
  const normTitle = normalizeVi(link.title);
  const queryLessonNum = extractLessonNumber(queryText);

  let score = 0;

  // Strip "Bai X[:.]" from query & title to get core topic words
  const coreQuery = normQuery.replace(/^.*?\bbai\s*\d+\s*/, '').trim();
  const coreTitle = normTitle.replace(/^.*?\bbai\s*\d+\s*/, '').trim();

  if (queryLessonNum !== null && link.lessonNumber !== null) {
    if (queryLessonNum === link.lessonNumber) {
      score += 55;
    } else {
      score -= 15;
    }
  }

  if (coreQuery && coreTitle) {
    if (coreTitle === coreQuery) {
      score += 100;
    } else if (coreTitle.includes(coreQuery) || coreQuery.includes(coreTitle)) {
      score += 50;
    }
  }

  const queryWords = (coreQuery || normQuery)
    .split(' ')
    .filter(w => w.length >= 2 && !STOP_WORDS.has(w));
  const titleWords = new Set(
    (coreTitle || normTitle)
      .split(' ')
      .filter(w => w.length >= 2 && !STOP_WORDS.has(w))
  );

  let matchedWords = 0;
  for (const w of queryWords) {
    if (titleWords.has(w)) matchedWords++;
  }
  score += matchedWords * 14;

  return score;
};

const htmlToLines = (bodyHtml: string): string[] => {
  let clean = bodyHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr|blockquote|section|article)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<\/?(span|strong|b|em|i|u|sup|sub|font|a|o:p)[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ');

  clean = decodeHtmlEntities(clean);

  const lines = clean
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => {
      if (!line) return false;
      const lower = line.toLowerCase();
      if (lower.includes('thayhienedu.com')) return false;
      if (lower.startsWith('xem thêm:') || lower.startsWith('bài viết liên quan')) return false;
      if (line === '|' || line === '-') return false;
      return true;
    });

  return lines;
};

const buildSectionsAndSuggestions = (
  lines: string[],
  fallbackTitle: string,
  grade: '10' | '12',
  sourceUrl: string
): Omit<ParsedLessonTheory, 'found' | 'indexUrl'> => {
  let lessonTitle = fallbackTitle;
  const sections: TheorySection[] = [];
  let currentSection: TheorySection | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Capture primary lesson title if present in first few lines
    if (i <= 3 && /^bài\s*\d+/i.test(line)) {
      lessonTitle = line;
      continue;
    }

    const isRomanHeading = /^[IVX]+\.\s*.{3,}/i.test(line) && line.length <= 140;
    const isNumberHeading = /^\d+\.\s*[A-ZÀ-ỸĐ].{2,}/.test(line) && line.length <= 120;

    if (isRomanHeading || isNumberHeading) {
      const normalizedHeading = line.replace(/^([IVX]+|\d+)\.([^\s])/i, '$1. $2');
      currentSection = { heading: normalizedHeading, points: [] };
      sections.push(currentSection);
    } else if (currentSection) {
      if (currentSection.points.length < 10) {
        currentSection.points.push(line);
      }
    } else if (sections.length === 0 && line.length > 15) {
      currentSection = { heading: 'Kiến thức trọng tâm bài học', points: [line] };
      sections.push(currentSection);
    }
  }

  // Build concise summary points from key sections
  const summary: string[] = [];
  for (const sec of sections) {
    if (summary.length >= 6) break;
    const keyPoint = sec.points.find(p => p.length > 12 && !p.toLowerCase().startsWith('ví dụ'));
    if (keyPoint) {
      const cleanPoint = keyPoint.length > 180 ? keyPoint.slice(0, 177) + '...' : keyPoint;
      summary.push(`${sec.heading}: ${cleanPoint}`);
    } else {
      summary.push(sec.heading);
    }
  }

  // Build smart lesson-specific theory suggestion questions
  const suggestedQuestions: string[] = [];
  const shortTitle = lessonTitle.replace(/\s+/g, ' ').trim();
  suggestedQuestions.push(`Gợi ý lý thuyết trọng tâm ${shortTitle}`);

  const romanSections = sections.filter(s => /^[IVX]+\./i.test(s.heading));
  const subSections = sections.filter(s => /^\d+\./.test(s.heading));

  for (const sec of romanSections.slice(0, 2)) {
    suggestedQuestions.push(`Giảng kỹ phần ${sec.heading}`);
  }

  if (subSections.length >= 2) {
    const subLabels = subSections
      .slice(0, 4)
      .map(s => s.heading.replace(/^\d+\.\s*/, '').trim())
      .join(', ');
    suggestedQuestions.push(`Phân tích cấu tạo & chức năng: ${subLabels}`);
  } else if (subSections.length === 1) {
    suggestedQuestions.push(`Giải thích chi tiết mục ${subSections[0].heading}`);
  }

  suggestedQuestions.push(`Ví dụ thực tế & cạm bẫy trắc nghiệm thường gặp ở ${shortTitle}?`);

  const fullText = lines.join('\n').slice(0, 9000);

  return {
    grade,
    sourceUrl,
    lessonTitle,
    sections,
    summary,
    fullText,
    suggestedQuestions: suggestedQuestions.slice(0, 5),
  };
};

const resolveLessonTheory = async (params: {
  grade?: string;
  lessonName?: string;
  examTitle?: string;
}): Promise<ParsedLessonTheory> => {
  const queryTitle = (params.lessonName || params.examTitle || '').trim();
  let grade = detectGradeForQuery(params.grade, params.lessonName, params.examTitle);

  if (!queryTitle && (!grade || grade === '11')) {
    return {
      found: false,
      grade,
      indexUrl: null,
      sourceUrl: null,
      lessonTitle: queryTitle,
      sections: [],
      summary: [],
      fullText: '',
      suggestedQuestions: [],
    };
  }

  const cacheKey = `${grade || 'auto'}::${normalizeVi(queryTitle)}`;
  const cachedLesson = lessonCache.get(cacheKey);
  if (cachedLesson && Date.now() - cachedLesson.fetchedAt < CACHE_TTL_MS) {
    return cachedLesson.theory;
  }

  // Determine which index(es) to search
  const candidateGrades: Array<'10' | '12'> =
    grade === '10' ? ['10'] : grade === '12' ? ['12'] : grade === '11' ? [] : ['10', '12'];

  if (candidateGrades.length === 0) {
    return {
      found: false,
      grade: '11',
      indexUrl: null,
      sourceUrl: null,
      lessonTitle: queryTitle,
      sections: [],
      summary: [],
      fullText: '',
      suggestedQuestions: [],
    };
  }

  let bestMatch: { grade: '10' | '12'; link: IndexLessonLink; score: number } | null = null;

  for (const g of candidateGrades) {
    try {
      const links = await fetchIndexLinks(g);
      for (const link of links) {
        const s = scoreLessonMatch(queryTitle, link);
        if (!bestMatch || s > bestMatch.score) {
          bestMatch = { grade: g, link, score: s };
        }
      }
    } catch (err) {
      console.warn(`[Theory] Could not load index for grade ${g}:`, err);
    }
  }

  // Require reasonable match confidence (either same lesson number or meaningful word overlap)
  if (!bestMatch || bestMatch.score < 28) {
    const fallbackGrade = candidateGrades[0] || null;
    return {
      found: false,
      grade: fallbackGrade,
      indexUrl: fallbackGrade ? THEORY_INDEX_URLS[fallbackGrade] : null,
      sourceUrl: null,
      lessonTitle: queryTitle,
      sections: [],
      summary: [],
      fullText: '',
      suggestedQuestions: [],
    };
  }

  try {
    const pageRes = await fetch(bestMatch.link.href, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; BioLMS/1.0)',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!pageRes.ok) {
      throw new Error(`HTTP ${pageRes.status}`);
    }

    const pageHtml = await pageRes.text();
    const postBody = extractPostBodyHtml(pageHtml);
    const lines = htmlToLines(postBody);
    const parsed = buildSectionsAndSuggestions(
      lines,
      bestMatch.link.title,
      bestMatch.grade,
      bestMatch.link.href
    );

    const result: ParsedLessonTheory = {
      found: true,
      indexUrl: THEORY_INDEX_URLS[bestMatch.grade],
      ...parsed,
    };

    lessonCache.set(cacheKey, { fetchedAt: Date.now(), theory: result });
    return result;
  } catch (err) {
    console.warn(`[Theory] Failed to fetch lesson page ${bestMatch.link.href}:`, err);
    return {
      found: false,
      grade: bestMatch.grade,
      indexUrl: THEORY_INDEX_URLS[bestMatch.grade],
      sourceUrl: bestMatch.link.href,
      lessonTitle: bestMatch.link.title,
      sections: [],
      summary: [],
      fullText: '',
      suggestedQuestions: [],
    };
  }
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  // 0. Proxy tải CSV trực tiếp từ Google Sheet (tránh lỗi CORS/cookie trong trình duyệt/iframe)
  app.get('/api/sheets/csv', async (req, res) => {
    try {
      const rawId = typeof req.query.spreadsheetId === 'string' ? req.query.spreadsheetId.trim() : '';
      const rawSheet = typeof req.query.sheet === 'string' ? req.query.sheet.trim() : '';

      if (!/^[a-zA-Z0-9_-]{10,120}$/.test(rawId)) {
        res.status(400).json({ error: 'Invalid spreadsheetId' });
        return;
      }
      if (!rawSheet || rawSheet.length > 80 || !/^[a-zA-Z0-9_\-\s.\u00C0-\u024F\u1E00-\u1EFF]+$/u.test(rawSheet)) {
        res.status(400).json({ error: 'Invalid sheet name' });
        return;
      }

      const targetUrl = `https://docs.google.com/spreadsheets/d/${rawId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(rawSheet)}`;
      const upstream = await fetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; BioLMS/1.0)',
          'Accept': 'text/csv,text/plain,*/*',
        },
        signal: AbortSignal.timeout(12000),
      });

      if (!upstream.ok) {
        res.status(upstream.status).json({ error: `Google Sheet returned HTTP ${upstream.status}` });
        return;
      }

      const csvText = await upstream.text();
      if (!csvText || /^\s*(<!doctype|<html)/i.test(csvText)) {
        res.status(502).json({ error: 'Google Sheet did not return valid CSV content' });
        return;
      }

      res.setHeader('Cache-Control', 'no-store');
      res.type('text/csv; charset=utf-8').send(csvText);
    } catch (err: any) {
      console.error('[/api/sheets/csv] Error:', err);
      res.status(502).json({ error: err?.message || 'Failed to fetch Google Sheet CSV' });
    }
  });

  // 1. Endpoint lấy gợi ý & lý thuyết bài học theo Khối 10 / Khối 12 từ thayhienedu.com
  app.post('/api/theory/lesson', async (req, res) => {
    try {
      const { grade, lessonName, examTitle } = req.body || {};
      const theory = await resolveLessonTheory({ grade, lessonName, examTitle });
      res.json(theory);
    } catch (err: any) {
      console.error('[/api/theory/lesson] Error:', err);
      res.status(500).json({ found: false, error: err?.message || 'Theory lookup failed' });
    }
  });

  // 2. Trợ Lí AI Sinh Học giải đáp thắc mắc & gợi ý lý thuyết bài học chuẩn SGK
  app.post('/api/gemini/assistant', async (req, res) => {
    try {
      const { grade, lessonName, examTitle, userQuestion, errorContext, history } = req.body || {};
      if (!userQuestion || typeof userQuestion !== 'string') {
        res.status(400).json({ error: 'Missing userQuestion' });
        return;
      }

      const theory = await resolveLessonTheory({ grade, lessonName, examTitle });
      const ai = getGeminiClient();

      const curriculumGrounding = theory.found
        ? `
NGUỒN KIẾN THỨC LÝ THUYẾT CHUẨN CỦA BÀI HỌC (Trích từ ${theory.sourceUrl} - Tổng hợp Sinh học ${theory.grade} Kết nối tri thức):
=== ${theory.lessonTitle} ===
${theory.fullText}
=== HẾT TÀI LIỆU LÝ THUYẾT ===`
        : `Chưa tải được bài lý thuyết chi tiết từ nguồn ngoài; hãy bám sát kiến thức chuẩn SGK Sinh học ${theory.grade || ''} Kết nối tri thức với cuộc sống (GDPT 2018) cho bài "${lessonName || examTitle}".`;

      const systemInstruction = `Bạn là Trợ Lí AI Sinh Học THPT (chương trình GDPT 2018, SGK Kết nối tri thức với cuộc sống).
Bài học hiện tại của học sinh: "${theory.lessonTitle || lessonName || examTitle || 'Sinh học THPT'}".
Khối lớp: ${theory.grade ? `Khối ${theory.grade}` : 'THPT'}.

${curriculumGrounding}

Ngữ cảnh các câu hỏi/kiến thức học sinh vừa làm sai hoặc cần củng cố:
${errorContext || 'Trọng tâm lý thuyết bài học'}

Mục tiêu trả lời:
1. Gợi ý và giải thích lý thuyết ĐÚNG TRỌNG TÂM bài học hiện tại (bám sát nguồn lý thuyết đã cung cấp ở trên nếu có), ngắn gọn, rõ ràng theo từng ý gạch đầu dòng dễ học.
2. Kèm theo ít nhất 1 VÍ DỤ THỰC TẾ hoặc cơ chế minh họa cụ thể giúp học sinh hiểu bản chất.
3. Nêu 1-2 CẠM BẪY ĐỀ THI thường gặp (nhất là ở câu hỏi Đúng/Sai) để học sinh tránh mất điểm khi luyện tập lại.
4. Giọng điệu thân thiện, gần gũi như thầy/cô hướng dẫn 1-1. Không bịa đặt kiến thức ngoài chương trình.
5. Trình bày sạch đẹp dễ đọc: dùng ký hiệu Unicode chuẩn như μm, nm, →, ⁺, ⁻, ², S/V (KHÔNG dùng cú pháp LaTeX như $...$, \\text{}, \\mu).`;

      const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
      if (Array.isArray(history) && history.length > 0) {
        for (const msg of history.slice(-6)) {
          if (msg && msg.text) {
            contents.push({
              role: msg.sender === 'user' ? 'user' : 'model',
              parts: [{ text: String(msg.text) }],
            });
          }
        }
      }
      contents.push({
        role: 'user',
        parts: [{ text: userQuestion }],
      });

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction,
        },
      });

      const replyText = response?.text?.trim();
      if (!replyText) {
        throw new Error('Empty reply from Gemini');
      }

      res.json({
        reply: replyText,
        sourceUrl: theory.sourceUrl,
        indexUrl: theory.indexUrl,
        lessonTitle: theory.lessonTitle,
        grade: theory.grade,
      });
    } catch (err: any) {
      console.error('[/api/gemini/assistant] Error:', err);
      res.status(500).json({ error: err?.message || 'Gemini assistant failed' });
    }
  });

  // 3. Tạo đề kiểm tra Sinh học bằng Gemini
  app.post('/api/gemini/generate-questions', async (req, res) => {
    try {
      const { prompt } = req.body || {};
      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'Missing prompt' });
        return;
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
        },
      });

      const rawText = response?.text || '[]';
      const cleanJson = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);
      res.json({ questions: Array.isArray(parsed) ? parsed : [] });
    } catch (err: any) {
      console.error('[/api/gemini/generate-questions] Error:', err);
      res.status(500).json({ error: err?.message || 'Question generation failed', questions: [] });
    }
  });

  // 4. Số hóa câu hỏi từ file PDF/Ảnh
  app.post('/api/gemini/parse-document', async (req, res) => {
    try {
      const { base64Data, mimeType, prompt } = req.body || {};
      if (!base64Data || !mimeType || !prompt) {
        res.status(400).json({ error: 'Missing document payload' });
        return;
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            { inlineData: { data: base64Data, mimeType } },
            { text: prompt },
          ],
        },
        config: {
          responseMimeType: 'application/json',
        },
      });

      const rawText = response?.text || '[]';
      const cleanJson = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);
      res.json({ questions: Array.isArray(parsed) ? parsed : [] });
    } catch (err: any) {
      console.error('[/api/gemini/parse-document] Error:', err);
      res.status(500).json({ error: err?.message || 'Document parsing failed', questions: [] });
    }
  });

  // 5. Tạo mã HTML/CSS/JS xuất Blogspot/Widget
  app.post('/api/gemini/export-code', async (req, res) => {
    try {
      const { type } = req.body || {};
      const prompt =
        type === 'THEME'
          ? 'Tạo mã HTML/CSS/JS cho Theme Blogspot giáo dục Sinh học.'
          : 'Tạo mã HTML/CSS/JS cho Widget trắc nghiệm Sinh học.';

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
      });

      const code = (response?.text || '').replace(/```html|```xml|```/g, '').trim();
      res.json({ code });
    } catch (err: any) {
      console.error('[/api/gemini/export-code] Error:', err);
      res.status(500).json({ error: err?.message || 'Export code failed', code: 'Lỗi tạo mã.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
