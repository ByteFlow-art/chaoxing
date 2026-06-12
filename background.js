// 新版简化后台服务 - 仅负责代理与 AI 接口的通信

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'testLatency') {
    const start = performance.now();
    const dummyQuestion = [{ id: 'ping', type: '单选题', title: '测试连通性', options: ['A', 'B'] }];
    
    handleBatchQuery(dummyQuestion, request.settings)
      .then(res => {
        const time = Math.round(performance.now() - start);
        sendResponse({ success: true, latency: time, status: 'OK' });
      })
      .catch(err => {
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (request.action === 'queryBatchAnswers') {
    handleBatchQuery(request.questions, request.settings)
      .then(answers => sendResponse({ success: true, data: answers }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // 保持通道开启以进行异步响应
  }
});

// 批量处理问题
async function handleBatchQuery(questions, settings) {
  if (!questions || questions.length === 0) return [];
  
  const { aiProvider, aiApiKey, aiApiUrl, aiModelName } = settings;
  if (!aiApiKey) {
    throw new Error('未配置 AI API Key。请在配置中填写。');
  }

  // 构造提示词
  let prompt = `你是一个自动答题助手。请根据提供的题目及选项直接给出正确答案。
必须以 JSON 数组的格式输出，数组中每个对象包含 id 和 answer 字段。
单选题或判断题 answer 字段格式为字符串，如 "A" 或 "正确"；多选题 answer 字段为字符串数组，如 ["A", "B"]。
填空题、简答题、论述题、名词解释、计算题、写作题等主观题，或者完形填空、复合题型、自定义题型，如果题目有多个填空/子问题输入框，请在 answer 字段中以字符串数组格式提供每个输入框/小题按顺序对应的答案，如 ["第一个填空答案", "第二个填空答案"]；如果只有一个输入框或简答区域，直接提供该答案的字符串，如 "这是简答题的详细解答内容..."。
不要包含任何 markdown 解释或多余叙述。

示例输出：
[
  {"id": 0, "answer": "A"},
  {"id": 1, "answer": ["A", "C"]},
  {"id": 2, "answer": "错误"},
  {"id": 3, "answer": ["第一个填空答案", "第二个填空答案"]},
  {"id": 4, "answer": "这是名词解释的详细定义和解释..."}
]

以下是待解答的题目：\n\n`;

  const allImages = [];

  questions.forEach(q => {
    prompt += `【题目 ID: ${q.id}】(${q.type})\n题目：${q.title}\n`;
    if (q.options && q.options.length > 0) {
      prompt += `选项：\n`;
      q.options.forEach((opt, idx) => {
        const letter = String.fromCharCode(65 + idx);
        prompt += `${letter}. ${opt}\n`;
      });
    }
    prompt += `\n`;
    
    const { cleanText, images } = extractAndRemoveImages(q.title);
    q.title = cleanText;
    allImages.push(...images);
    if (q.options) {
      q.options.forEach(opt => {
        const { images: optImages } = extractAndRemoveImages(opt);
        allImages.push(...optImages);
      });
    }
  });

  // 调用大模型
  let url = '';
  let headers = { 'Content-Type': 'application/json' };
  let body = {};
  let controller = new AbortController();

  let modelToUse = aiModelName ? aiModelName.trim() : 'gpt-4o-mini';
  if (modelToUse === 'deepseek-v4-flash') modelToUse = 'deepseek-chat';
  if (modelToUse === 'gemini-2.5-flash') modelToUse = 'gemini-1.5-flash';

  if (aiProvider === 'gemini') {
    let baseUrl = aiApiUrl ? aiApiUrl.trim() : 'https://generativelanguage.googleapis.com';
    baseUrl = baseUrl.split('?')[0].replace(/\/+$/, '').replace(/:generateContent$/, '').replace(/\/models\/[^/]+$/, '').replace(/\/models$/, '');
    if (!baseUrl.includes('/v1beta') && !baseUrl.includes('/v1')) baseUrl += '/v1beta';

    const parts = [{ text: prompt }];
    allImages.forEach(img => {
      const part = toGeminiPart(img);
      if (part) parts.push(part);
    });

    url = `${baseUrl}/models/${modelToUse}:generateContent?key=${aiApiKey}`;
    body = {
      contents: [{ parts: parts }],
      generationConfig: { responseMimeType: 'application/json' }
    };
  } else if (aiProvider === 'anthropic') {
    let baseUrl = aiApiUrl || 'https://api.anthropic.com/v1';
    baseUrl = baseUrl.replace(/\/+$/, '').replace(/\/messages\/?$/, '');
    url = baseUrl + '/messages';
    headers['x-api-key'] = aiApiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: modelToUse,
      max_tokens: 4000,
      messages: [
        { role: 'user', content: prompt }
      ]
    };
  } else {
    // OpenAI 兼容接口
    let baseUrl = aiApiUrl || 'https://api.openai.com/v1';
    baseUrl = baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions\/?$/, '');
    url = baseUrl + '/chat/completions';
    headers['Authorization'] = `Bearer ${aiApiKey}`;
    body = {
      model: modelToUse,
      messages: [
        { role: 'system', content: 'You are a helpful assistant that outputs only JSON.' },
        { role: 'user', content: prompt }
      ]
    };
  }

  const timeoutId = setTimeout(() => controller.abort(), 60000); // 60s timeout for batch
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`AI 请求失败 (${res.status}): ${errText}`);
    }

    const data = await res.json();
    let aiResponseText = '';

    if (aiProvider === 'gemini') {
      aiResponseText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    } else if (aiProvider === 'anthropic') {
      aiResponseText = data.content?.[0]?.text || '';
    } else {
      aiResponseText = data.choices?.[0]?.message?.content || '';
    }

    console.log('AI 原始响应:', aiResponseText);
    const jsonStr = extractJson(aiResponseText);
    const answersArray = JSON.parse(jsonStr);

    if (!Array.isArray(answersArray)) {
      throw new Error('AI 未返回 JSON 数组');
    }

    // 将生成的答案与传入的 questions 进行合并
    const resultMap = {};
    answersArray.forEach(ans => {
      resultMap[ans.id] = ans.answer;
    });

    return questions.map(q => ({
      ...q,
      answer: resultMap[q.id] || null
    }));

  } catch (e) {
    clearTimeout(timeoutId);
    throw e;
  }
}

// ==========================
// 辅助函数
// ==========================

function extractAndRemoveImages(text) {
  if (!text) return { cleanText: '', images: [] };
  const images = [];
  const regex = /\[图片:\s*(data:image\/[^\]]+)\]/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    images.push(match[1]);
  }
  const cleanText = text.replace(/\[图片:\s*data:image\/[^\]]+\]/g, '').trim();
  return { cleanText, images };
}

function toGeminiPart(base64Url) {
  const match = base64Url.match(/^data:(image\/[^;]+);base64,([\s\S]+)$/);
  if (match) {
    return {
      inlineData: {
        mimeType: match[1],
        data: match[2]
      }
    };
  }
  return null;
}

function extractJson(text) {
  let cleaned = text.trim();
  const firstBrace = cleaned.indexOf('[');
  const lastBrace = cleaned.lastIndexOf(']');
  
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  }
  
  cleaned = cleaned.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/, '');
  
  // 清理可能导致 JSON 解析失败的尾随逗号
  cleaned = cleaned.replace(/,\s*([\]}])/g, '$1');
  
  return cleaned.trim();
}
