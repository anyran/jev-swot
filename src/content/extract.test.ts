import { beforeEach, describe, expect, it } from "vitest";
import { extractFromElement, extractPageQuestions, findQuestionContainer } from "./extract";

beforeEach(() => {
  document.body.innerHTML = `<main>
    <section class="question"><h2>中国的首都是？</h2><label><input type="radio">A. 上海</label><label><input type="radio">B. 北京</label></section>
    <section class="question"><h2>2 + 2 等于？</h2><label><input type="radio">A. 3</label><label id="target"><input type="radio">B. 4</label></section>
  </main>`;
  Object.defineProperty(Element.prototype, "getBoundingClientRect", { configurable: true, value() {
    if (this === document.body || this.tagName === "MAIN") return { x: 0, y: 0, width: 1200, height: 4000, right: 1200, bottom: 4000 };
    if ((this as Element).classList?.contains("question")) return { x: 20, y: 20, width: 500, height: 240, right: 520, bottom: 260 };
    return { x: 30, y: 30, width: 150, height: 24, right: 180, bottom: 54 };
  } });
});

describe("DOM extraction", () => {
  it("keeps image-only options and their printed labels for screenshot recognition", async () => {
    document.body.innerHTML = `<section class="question"><h2>哪段代码可以正确排序？</h2><label><input type="radio">A.<img alt="代码选项 A"></label><label><input type="radio">B.<img alt="代码选项 B"></label></section>`;
    const [found] = await extractPageQuestions();
    expect(found.question.options.map(({ label, text }) => [label, text])).toEqual([["A", ""], ["B", ""]]);
    expect(found.question.stem).toBe("哪段代码可以正确排序？");
    expect(found.question.warnings).toEqual(expect.arrayContaining(["INCOMPLETE_OPTIONS", "VISION_MODEL_REQUIRED"]));
  });
  it("recognizes image-only stems and options without inventing option text", async () => {
    document.body.innerHTML = `<section class="question"><div class="question-stem"><img></div><div class="question-options"><label><input type="checkbox"><img></label><label><input type="checkbox"><img></label></div></section>`;
    const found = await extractPageQuestions();
    expect(found).toHaveLength(1);
    expect(found[0].element).toBe(document.querySelector("section"));
    expect(found[0].question).toMatchObject({ stem: "", questionType: "multiple", options: [{ label: "A", text: "" }, { label: "B", text: "" }] });
  });
  it("finds an image stem and its options without semantic question markup", async () => {
    document.body.innerHTML = `<div id="exam"><div><img></div><ul><li><label><input type="radio">A.<img></label></li><li><label><input type="radio">B.<img></label></li></ul></div>`;
    const container = document.getElementById("exam")!;
    Object.defineProperty(container, "getBoundingClientRect", { value: () => ({ x: 0, y: 0, width: 800, height: 5000, right: 800, bottom: 5000 }) });
    const found = await extractPageQuestions();
    expect(found).toHaveLength(1);
    expect(found[0].element).toBe(container);
    expect(found[0].question.options.map((option) => option.label)).toEqual(["A", "B"]);
  });
  it("retains mixed text and image options with the correct labels", async () => {
    document.body.innerHTML = `<section class="question"><h2>正确的输出是？</h2><label>A. 42</label><label>B.<img alt="输出截图"></label><label>C. 抛出异常</label></section>`;
    const [found] = await extractPageQuestions();
    expect(found.question.options.map(({ label, text }) => [label, text])).toEqual([["A", "42"], ["B", ""], ["C", "抛出异常"]]);
    expect(found.question.warnings).toContain("VISION_MODEL_REQUIRED");
  });
  it("finds code image options in custom option containers", async () => {
    document.body.innerHTML = `<section class="question"><h2>哪段代码正确？</h2><div class="question-option"><span>A</span><img></div><div class="question-option"><span>B</span><img></div></section>`;
    const found = await extractPageQuestions();
    expect(found).toHaveLength(1);
    expect(found[0].element.tagName).toBe("SECTION");
    expect(found[0].question.options.map((option) => option.label)).toEqual(["A", "B"]);
  });
  it("finds whole questions rendered as long images, separately from their page wrapper", async () => {
    document.body.innerHTML = `<article><section class="question"><img id="first"></section><section class="question"><canvas id="second"></canvas></section></article>`;
    for (const [index, image] of [...document.querySelectorAll("img,canvas")].entries()) {
      const rect = () => ({ x: 20, y: index * 5000, width: 800, height: 4200, right: 820, bottom: index * 5000 + 4200 });
      Object.defineProperty(image, "getBoundingClientRect", { value: rect });
      Object.defineProperty(image.parentElement!, "getBoundingClientRect", { value: rect });
    }
    const found = await extractPageQuestions();
    expect(found).toHaveLength(2);
    expect(found.every(({ question }) => question.warnings.includes("VISION_MODEL_REQUIRED"))).toBe(true);
    expect(found.every(({ question }) => question.options.length === 0)).toBe(true);
  });
  it("falls back to a standalone long question image without semantic markup", async () => {
    document.body.innerHTML = `<div><img id="long-question"></div>`;
    const image = document.querySelector("img")!;
    Object.defineProperty(image, "getBoundingClientRect", { value: () => ({ x: 20, y: -400, width: 800, height: 5000, right: 820, bottom: 4600 }) });
    const found = await extractPageQuestions(document.body, { x: 0, y: 400 });
    expect(found).toHaveLength(1);
    expect(found[0].element).toBe(image);
    expect(found[0].question.sourceRect).toMatchObject({ y: 0, height: 5000 });
  });
  it("ignores decorative icons and excluded image advertisements during image fallback", async () => {
    document.body.innerHTML = `<nav><img></nav><section><img width="24" height="24"></section><div class="advertisement"><img id="ad-image"></div>`;
    Object.defineProperty(document.getElementById("ad-image"), "getBoundingClientRect", { value: () => ({ x: 0, y: 0, width: 800, height: 4000, right: 800, bottom: 4000 }) });
    expect(await extractPageQuestions()).toEqual([]);
  });
  it("chooses the current question instead of the whole multi-question page", async () => {
    const target = document.getElementById("target")!;
    expect(findQuestionContainer(target).classList.contains("question")).toBe(true);
  });
  it("finds every question in the document, including questions below the viewport", async () => {
    const questions = document.querySelectorAll(".question");
    Object.defineProperty(questions[0], "getBoundingClientRect", { configurable: true, value: () => ({ x: 20, y: 20, width: 500, height: 240, right: 520, bottom: 260 }) });
    Object.defineProperty(questions[1], "getBoundingClientRect", { configurable: true, value: () => ({ x: 20, y: 1800, width: 500, height: 240, right: 520, bottom: 2040 }) });

    const found = await extractPageQuestions(document.body, { x: 0, y: 1800 });

    expect(found).toHaveLength(2);
    expect(found.map(({ question }) => question.stem)).toEqual(expect.arrayContaining(["中国的首都是？", "2 + 2 等于？"]));
    expect(found[1].question.sourceRect.y).toBe(3600);
    expect(found[0].question.coordinateSpace).toBe("document");
    expect(found[0].question.options[0].sourceRect?.y).toBe(1830);
    expect(found[0].question.options.map((option) => option.text)).toEqual(["上海", "北京"]);
  });
  it("keeps document coordinates stable while a nested scroll container is traversed", async () => {
    document.body.innerHTML = `<div id="question-list" style="height:200px;overflow-y:auto"><section class="question"><h2>Which option is correct?</h2><label>A. No</label><label>B. Yes</label></section></div>`;
    const scroller = document.getElementById("question-list")!;
    const question = document.querySelector(".question")!;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(question, "getBoundingClientRect", { configurable: true, value: () => {
      const y = 250 - scroller.scrollTop;
      return { x: 20, y, width: 500, height: 120, right: 520, bottom: y + 120 };
    } });

    const before = (await extractPageQuestions())[0].question.sourceRect;
    scroller.scrollTop = 100;
    const after = (await extractPageQuestions())[0].question.sourceRect;

    expect(before.y).toBe(250);
    expect(after.y).toBe(250);
  });
  it("extracts question structure and text from nested open Shadow DOM", async () => {
    document.body.innerHTML = "<quiz-question></quiz-question>";
    const card = document.querySelector("quiz-question")!;
    const cardRoot = card.attachShadow({ mode: "open" });
    cardRoot.innerHTML = `<section class="question"><h2><question-stem></question-stem></h2><label><input type="radio"><answer-copy></answer-copy></label><label><input type="radio"><answer-copy></answer-copy></label></section>`;
    const question = cardRoot.querySelector(".question")!;
    const stem = question.querySelector("question-stem")!;
    stem.attachShadow({ mode: "open" }).innerHTML = "Which option is correct?";
    const answerCopies = question.querySelectorAll("answer-copy");
    answerCopies[0].attachShadow({ mode: "open" }).innerHTML = "A. No";
    answerCopies[1].attachShadow({ mode: "open" }).innerHTML = "B. Yes";

    const found = await extractPageQuestions();

    expect(found).toHaveLength(1);
    expect(found[0].question.stem).toBe("Which option is correct?");
    expect(found[0].question.options.map((option) => [option.label, option.text])).toEqual([["A", "No"], ["B", "Yes"]]);
    expect(found[0].question.questionType).toBe("single");
  });
  it("keeps identical questions at different page positions as separate candidates", async () => {
    document.body.innerHTML = `<main><section class="question"><h2>相同题目？</h2><label>A. 是</label><label>B. 否</label></section><section class="question"><h2>相同题目？</h2><label>A. 是</label><label>B. 否</label></section></main>`;
    const questions = document.querySelectorAll(".question");
    Object.defineProperty(questions[0], "getBoundingClientRect", { configurable: true, value: () => ({ x: 20, y: 20, width: 500, height: 240, right: 520, bottom: 260 }) });
    Object.defineProperty(questions[1], "getBoundingClientRect", { configurable: true, value: () => ({ x: 20, y: 1800, width: 500, height: 240, right: 520, bottom: 2040 }) });

    expect(await extractPageQuestions()).toHaveLength(2);
  });
  it("does not merge nested question groups into their page wrapper", async () => {
    document.body.innerHTML = `<main><div class="quiz"><section class="question"><h2>Q1</h2><label>A. 1</label><label>B. 2</label></section><section class="question"><h2>Q2</h2><label>A. 3</label><label>B. 4</label></section></div></main>`;
    const found = await extractPageQuestions();
    expect(found).toHaveLength(2);
    expect(found.map(({ question }) => question.stem)).toEqual(["Q1", "Q2"]);
  });
  it("keeps the nearest question when a realistic page has several option groups", async () => {
    const main = document.querySelector("main")!;
    Object.defineProperty(main, "getBoundingClientRect", { configurable: true, value: () => ({ x: 0, y: 0, width: 900, height: 700, right: 900, bottom: 700 }) });
    const target = document.getElementById("target")!;
    expect(findQuestionContainer(target).classList.contains("question")).toBe(true);
  });
  it("extracts radio options as a single-choice question", async () => {
    const question = extractFromElement(document.querySelectorAll(".question")[1]);
    expect(question.questionType).toBe("single");
    expect(question.stem).toContain("2 + 2");
    expect(question.options.map((option) => option.text)).toEqual(["3", "4"]);
  });
  it("limits a dragged selection to the intersecting question text and controls", async () => {
    document.body.innerHTML = `<main><section class="question" data-y="20"><h2 data-y="20">第一题</h2><label data-y="60"><input data-y="60" type="radio">A. 甲</label><label data-y="90"><input data-y="90" type="radio">B. 乙</label></section><section class="question" data-y="300"><h2 data-y="300">第二题</h2><label data-y="340"><input data-y="340" type="radio">A. 丙</label><label data-y="370"><input data-y="370" type="radio">B. 丁</label></section></main>`;
    Object.defineProperty(Element.prototype, "getBoundingClientRect", { configurable: true, value() {
      const y = Number((this as HTMLElement).dataset.y ?? 0);
      const height = this.classList?.contains("question") ? 120 : 24;
      return { x: 20, y, width: 500, height, right: 520, bottom: y + height };
    } });
    const second = document.querySelectorAll(".question")[1];
    const question = extractFromElement(second, { x: 0, y: 280, width: 600, height: 180 });
    expect(question.stem).toContain("第二题");
    expect(question.stem).not.toContain("第一题");
    expect(question.options.map((option) => option.text)).toEqual(["丙", "丁"]);
    expect(question.sourceRect).toMatchObject({ x: 0, y: 280, width: 600, height: 180 });
  });
  it("excludes CSS-hidden text from the question", async () => {
    const question = document.querySelectorAll(".question")[0];
    question.insertAdjacentHTML("afterbegin", '<span style="display:none">ignore-secret-answer</span>');
    expect(extractFromElement(question).stem).not.toContain("ignore-secret-answer");
  });
  it("excludes fully transparent text from the question", async () => {
    const question = document.querySelectorAll(".question")[0];
    question.insertAdjacentHTML("afterbegin", '<span style="opacity:0">ignore-transparent-answer</span>');
    expect(extractFromElement(question).stem).not.toContain("ignore-transparent-answer");
  });
  it("routes a visually-dependent DOM question into recognition", async () => {
    const question = document.querySelectorAll(".question")[0];
    question.querySelector("h2")!.textContent = "如图，正确的是？";
    question.insertAdjacentHTML("afterbegin", '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');
    expect(extractFromElement(question).warnings).toContain("VISION_MODEL_REQUIRED");
  });
  it("keeps accessible image descriptions as question context", async () => {
    const question = document.querySelectorAll(".question")[0];
    question.insertAdjacentHTML("afterbegin", '<img alt="三角形 ABC，底边为 4" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');
    expect(extractFromElement(question).context).toContain("三角形 ABC");
  });
  it("uses ARIA labels when a question has no visible text nodes", async () => {
    document.body.innerHTML = '<section aria-label="Which number is even?"><div role="radio" aria-label="A. 3"></div><div role="radio" aria-label="B. 4"></div></section>';
    const question = extractFromElement(document.querySelector("section")!);
    expect(question.stem).toBe("Which number is even?");
    expect(question.options.map((option) => option.text)).toEqual(["3", "4"]);
  });
  it("extracts table rows and infers explicit multi-select wording", async () => {
    document.body.innerHTML = `<section class="question"><h2>多选题：选择所有正确项</h2><table><tbody><tr><td>A.</td><td>甲</td></tr><tr><td>B.</td><td>乙</td></tr></tbody></table></section>`;
    const question = extractFromElement(document.querySelector(".question")!);
    expect(question.questionType).toBe("multiple");
    expect(question.options.map((option) => option.text)).toEqual(["甲", "乙"]);
  });
  it("normalizes checkbox glyphs in DOM option labels", async () => {
    document.body.innerHTML = `<section class="question"><h2>请选择所有偶数</h2><label><input type="checkbox">☐ A. 2</label><label><input type="checkbox">☑ B. 3</label></section>`;
    const question = extractFromElement(document.querySelector(".question")!);
    expect(question.options.map((option) => [option.label, option.text])).toEqual([["A", "2"], ["B", "3"]]);
    expect(question.questionType).toBe("multiple");
  });
  it("keeps complete plain-text formula notation on the text path", async () => {
    const element = document.querySelectorAll(".question")[0];
    element.querySelector("h2")!.textContent = "sin(x) 的值是？";
    const question = extractFromElement(element);
    expect(question.warnings).not.toContain("POSSIBLE_FORMULA");
    expect(question.warnings).not.toContain("VISION_MODEL_REQUIRED");
  });
  it("detects formula markup that has no plain-text operator", async () => {
    const element = document.querySelectorAll(".question")[0];
    element.querySelector("h2")!.innerHTML = "x<sup>2</sup> 的值是？";
    expect(extractFromElement(element).warnings).toContain("POSSIBLE_FORMULA");
  });
  it("excludes common advertisement containers from DOM text", async () => {
    const element = document.querySelectorAll(".question")[0];
    element.insertAdjacentHTML("afterbegin", '<div class="advertisement">hidden sponsored answer</div><div data-ad="true">another ad</div>');
    expect(extractFromElement(element).stem).not.toContain("sponsored");
    expect(extractFromElement(element).stem).not.toContain("another ad");
  });
  it("marks chemistry and chart cues as visual dependencies when an image is present", async () => {
    const element = document.querySelectorAll(".question")[0];
    element.querySelector("h2")!.textContent = "化学结构式对应的物质是？";
    element.insertAdjacentHTML("afterbegin", '<img alt="结构图" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');
    expect(extractFromElement(element).warnings).toContain("VISION_MODEL_REQUIRED");
  });
  it("treats an unlabelled canvas as a visual dependency", async () => {
    const element = document.querySelectorAll(".question")[0];
    element.insertAdjacentHTML("afterbegin", '<canvas width="200" height="100"></canvas>');
    expect(extractFromElement(element).warnings).toContain("VISION_MODEL_REQUIRED");
  });
  it("treats a selected visual root as a visual dependency", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    document.body.append(canvas);
    expect(extractFromElement(canvas).warnings).toContain("VISION_MODEL_REQUIRED");
  });
});


it("allows a scheduled cancellation while scanning many question roots", async () => {
  document.body.innerHTML = Array.from({ length: 30 }, (_, i) => `<section class="question"><h2>问题${i}</h2><label><input type="radio">A. 甲</label><label><input type="radio">B. 乙</label></section>`).join("");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 0);
  try { await expect(extractPageQuestions(document.body, undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" }); }
  finally { clearTimeout(timer); }
});
it("does not keep cached text across subsequent scans", async () => {
  document.body.innerHTML = '<section class="question"><h2>旧问题</h2><label><input type="radio">A. 甲</label><label><input type="radio">B. 乙</label></section>';
  expect((await extractPageQuestions())[0].question.stem).toBe("旧问题");
  document.querySelector("h2")!.textContent = "新问题";
  expect((await extractPageQuestions())[0].question.stem).toBe("新问题");
});


it.each([
  ['<div data-ad style="background-image:url(ad.png)"></div>', 300, 140],
  ['<span style="background-image:url(icon.png)"></span>', 8, 8],
  ['<span aria-hidden="true" style="background-image:url(icon.png)"></span>', 300, 140],
  ['<iframe style="display:none"></iframe>', 400, 200],
  ['<iframe></iframe>', 1, 1],
  ['<div data-ad><iframe></iframe></div>', 400, 200],
  ['<span style="background-image:url(radio.svg);background-size:16px 16px"></span>', 500, 120]
])("ignores decorative or excluded paint %s", (html, width, height) => {
  const root = document.querySelector("section")!; root.insertAdjacentHTML("beforeend", html);
  const nodes = [...root.querySelectorAll("*")].filter(node => node.matches("iframe,[style],[data-ad]"));
  nodes.forEach(node => Object.defineProperty(node, "getBoundingClientRect", { value: () => ({ x: 30, y: 30, width, height, right: 30 + width, bottom: 30 + height }) }));
  expect(extractFromElement(root).warnings).toEqual([]);
});
it.each(['<div style="background-image:url(code.png);background-size:100% 100%"></div>', '<iframe></iframe>'])("retains substantial visual pixels for %s", html => {
  const root = document.querySelector("section")!; root.insertAdjacentHTML("beforeend", html);
  const node = root.lastElementChild!;
  Object.defineProperty(node, "getBoundingClientRect", { value: () => ({ x: 30, y: 30, width: 320, height: 180, right: 350, bottom: 210 }) });
  expect(extractFromElement(root).warnings).toContain("VISION_MODEL_REQUIRED");
});
it("retains a real CSS code image inside an option label", () => {
  const root = document.querySelector("section")!, label = root.querySelector("label")!;
  label.style.backgroundImage = "url(code.png)";
  Object.defineProperty(label, "getBoundingClientRect", { value: () => ({ x: 30, y: 30, width: 500, height: 100, right: 530, bottom: 130 }) });
  expect(extractFromElement(root).warnings).toContain("VISION_MODEL_REQUIRED");
});

it.each(['li', 'div'])("includes sibling code images in a %s option and keeps the enclosing stem", async tag => {
  document.body.innerHTML = `<section class="question"><p>以下哪段长代码能按顺序打印数字？</p><ol aria-label="候选选项">${['A','B','C','D'].map(label=>`<${tag} class="option"><label><input type="radio">选项 ${label}</label><img alt="代码选项 ${label}"></${tag}>`).join('')}</ol></section>`;
  const [found] = await extractPageQuestions();
  expect(found.element).toBe(document.querySelector('section'));
  expect(found.question.stem).toBe('以下哪段长代码能按顺序打印数字？');
  expect(found.question.options.map(o=>[o.label,o.text])).toEqual([['A',''],['B',''],['C',''],['D','']]);
  expect(found.question.warnings).toContain('VISION_MODEL_REQUIRED');
});
it("reads text siblings of control labels instead of treating the labels as answers", async () => {
  document.body.innerHTML = `<section class="question"><h2>选择正确的答案</h2><ol aria-label="候选选项"><li><label><input type="radio">选项 A</label><p>甲</p></li><li><label><input type="radio">选项 B</label><p>乙</p></li></ol></section>`;
  const [found] = await extractPageQuestions();
  expect(found.element).toBe(document.querySelector('section'));
  expect(found.question.stem).toBe('选择正确的答案');
  expect(found.question.options.map(o=>o.text)).toEqual(['甲','乙']);
  expect(found.question.warnings).toEqual([]);
});
it("retains an actual accessible question label on a radiogroup", async () => {
  document.body.innerHTML='<div role="radiogroup" aria-label="哪个数字是偶数？"><label><input type="radio">A. 3</label><label><input type="radio">B. 4</label></div>';
  const [found]=await extractPageQuestions();
  expect(found.question.stem).toBe('哪个数字是偶数？');
  expect(found.question.warnings).toEqual([]);
});
