const { Plugin, MarkdownRenderChild, MarkdownRenderer, Modal, requestUrl } = require("obsidian");

const endpoint = "https://api.open-meteo.com/v1/forecast?latitude=39.90&longitude=116.41&current=temperature_2m,weather_code&timezone=Asia%2FShanghai&forecast_days=1";
const refreshMs = 15 * 60 * 1000;
const minuteMs = 60 * 1000;
const dayMs = 24 * 60 * minuteMs;
const shanghaiOffsetMs = 8 * 60 * minuteMs;
const inboxPath = "00 收件箱/收件箱.md";
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", weekday: "long", month: "long", day: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function greeting(hour) {
  if (hour < 5) return "夜深了";
  if (hour < 11) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function condition(code) {
  if (code === 0) return "晴";
  if (code <= 3) return "多云";
  if (code <= 48) return "雾";
  if (code <= 57) return "毛毛雨";
  if (code <= 67) return "雨";
  if (code <= 77) return "雪";
  if (code <= 82) return "阵雨";
  if (code <= 86) return "阵雪";
  return "雷阵雨";
}

function validWeather(weather) {
  return Number.isFinite(weather?.temperature_2m)
    && Number.isInteger(weather.weather_code)
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(weather.time);
}

function timeProgress(now) {
  const localTime = now.getTime() + shanghaiOffsetMs;
  const local = new Date(localTime);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const today = Date.UTC(year, month, local.getUTCDate());
  const monday = today - ((local.getUTCDay() + 6) % 7) * dayMs;
  const periods = [
    [Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1)],
    [Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1)],
    [monday, monday + 7 * dayMs],
    [today, today + dayMs],
  ];
  return periods.map(([start, end]) => Math.floor(100 * (localTime - start) / (end - start)));
}

function appendCapture(markdown, type, content, now) {
  const timestamp = new Date(now.getTime() + shanghaiOffsetMs)
    .toISOString().slice(0, 16).replace("T", " ");
  const quoted = content.split(/\r\n?|\n/).map(line => "> " + line).join("\n");
  const separator = markdown.endsWith("\n\n") ? "" : markdown.endsWith("\n") ? "\n" : "\n\n";
  return markdown + separator + "## " + timestamp + "｜" + type + "\n\n" + quoted + "\n";
}

class CaptureModal extends Modal {
  constructor(app, type) {
    super(app);
    this.type = type;
  }

  onOpen() {
    this.setTitle("记录" + this.type);
    const isCandidate = this.type === "待办";
    this.contentEl.createEl("p", {
      text: isCandidate ? "先存为收件箱里的待办候选，确认后再录入待办卡。" : "保存到收件箱。",
    });
    const form = this.contentEl.createEl("form", { cls: "xiaolian-capture-form" });
    const input = form.createEl("textarea", { attr: {
      "aria-label": this.type + "内容", rows: "5", required: "",
    } });
    const status = form.createDiv({ attr: { role: "status" } });
    const save = form.createEl("button", {
      text: "保存到收件箱", cls: "mod-cta", attr: { type: "submit" },
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const content = input.value.trim();
      if (!content || save.disabled) return;
      save.disabled = true;
      input.readOnly = true;
      status.setText("正在保存…");
      try {
        const inbox = this.app.vault.getFileByPath(inboxPath);
        if (!inbox) throw new Error("找不到收件箱");
        const type = isCandidate ? "待办候选" : this.type;
        const now = new Date();
        await this.app.vault.process(inbox, markdown => appendCapture(markdown, type, content, now));
        status.setText("已保存到收件箱。");
        input.value = "";
      } catch (error) {
        status.setText("保存失败：" + error.message);
      } finally {
        save.disabled = false;
        input.readOnly = false;
        input.focus();
      }
    });
    input.focus();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class WeatherCard extends MarkdownRenderChild {
  constructor(container, plugin) {
    super(container);
    this.plugin = plugin;
  }

  onload() {
    const card = this.containerEl.createDiv({ cls: "xiaolian-weather xiaolian-home-hero" });
    const header = card.createDiv({ cls: "xiaolian-weather-header" });
    const intro = header.createDiv({ cls: "xiaolian-home-intro" });
    const time = intro.createDiv({ cls: "xiaolian-weather-muted" });
    const heading = intro.createEl("h2");
    const row = header.createDiv({ cls: "xiaolian-weather-row" });
    const status = row.createSpan();
    status.setAttr("aria-live", "polite");
    const button = row.createEl("button", {
      text: "↻", attr: { "aria-label": "刷新天气", title: "刷新天气" },
    });
    const progressGrid = card.createDiv({ cls: "xiaolian-time-progress" });
    const progressItems = ["年", "月", "周", "日"].map(label => {
      const item = progressGrid.createDiv();
      const caption = item.createDiv({ cls: "xiaolian-time-progress-caption" });
      caption.createSpan({ text: label });
      const percentage = caption.createSpan();
      const bar = item.createEl("progress");
      bar.max = 100;
      bar.setAttr("aria-label", label + "时间进度");
      return { percentage, bar };
    });
    const capture = card.createDiv({ cls: "xiaolian-capture-actions" });
    capture.createSpan({ text: "快速捕捉" });
    for (const type of ["灵感", "待办", "草稿"]) {
      const action = capture.createEl("button", { text: "＋ " + type });
      this.registerDomEvent(action, "click", () => new CaptureModal(this.plugin.app, type).open());
    }

    let displayedMinute;
    const updateClock = () => {
      const now = new Date();
      const minute = Math.floor(now.getTime() / minuteMs);
      if (minute === displayedMinute) return;
      displayedMinute = minute;
      const hour = Number(clock.formatToParts(now).find(part => part.type === "hour").value);
      heading.setText(greeting(hour));
      time.setText(clock.format(now));
      timeProgress(now).forEach((value, index) => {
        const { percentage, bar } = progressItems[index];
        percentage.setText(value + "%");
        bar.value = value;
      });
    };

    const render = () => {
      const { weather, pending, failed } = this.plugin;
      button.disabled = Boolean(pending);
      if (!weather) {
        status.setText(failed ? "北京（示例） · 天气暂时不可用" : "北京（示例） · 正在读取天气");
        return;
      }
      const timestamp = weather.time.slice(5).replace("T", " ");
      const suffix = failed ? " · 刷新失败，显示上次结果" : "";
      status.setText("北京（示例） · " + condition(weather.weather_code) + " " +
        weather.temperature_2m + " °C · 数据时间 " + timestamp + suffix);
    };

    this.plugin.listeners.add(render);
    this.register(() => this.plugin.listeners.delete(render));
    this.registerDomEvent(button, "click", () => void this.plugin.refresh(true));
    this.registerInterval(window.setInterval(updateClock, 1000));
    this.registerInterval(window.setInterval(() => void this.plugin.refresh(), 60000));
    updateClock();
    render();
    void this.plugin.refresh();
  }
}

const taskPath = "系统/状态卡-待办跟进.md";
const quotePath = "40 资料/每日金句.md";
const dailyTemplate = "90 模板/日记模板.md";
const habits = ["阅读", "学习复盘", "运动"];
const habitStart = "<!-- homepage-habits:start -->";
const habitEnd = "<!-- homepage-habits:end -->";

function localDay(now) {
  return Math.floor((now.getTime() + shanghaiOffsetMs) / dayMs);
}

function dayName(day) {
  return new Date(day * dayMs).toISOString().slice(0, 10);
}

function journalPath(day) {
  return "10 日记/" + dayName(day) + ".md";
}

function groupTasks(markdown, day) {
  const today = dayName(day);
  const weekday = (new Date(day * dayMs).getUTCDay() + 6) % 7;
  const sunday = dayName(day + 6 - weekday);
  const groups = { "本周到期": [], "已逾期": [], "无明确截止": [] };
  const managed = markdown.split("<!-- tasks:start -->")[1]?.split("<!-- tasks:end -->")[0] ?? "";
  const actionable = managed.split(/^## 还没做完\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  const blocks = actionable.matchAll(/<!-- task:([a-z0-9-]+) kind:action -->\s*- \[ \] ([^\n]+?) \^\1\s*\n([\s\S]*?)<!-- \/task -->/g);
  for (const [, id, title, details] of blocks) {
    const due = details.match(/^\s*- 截止：([0-9]{4}-[0-9]{2}-[0-9]{2})\s*$/m)?.[1];
    const item = { id, title, due };
    if (!due) groups["无明确截止"].push(item);
    else if (due < today) groups["已逾期"].push(item);
    else if (due <= sunday) groups["本周到期"].push(item);
  }
  return groups;
}

function checkedHabits(markdown) {
  const body = markdown.split(habitStart)[1]?.split(habitEnd)[0] ?? "";
  return new Set([...body.matchAll(/^- (.+)$/gm)].map(match => match[1].trim()));
}

function writeHabit(markdown, habit, checked) {
  const start = markdown.indexOf(habitStart);
  const end = markdown.indexOf(habitEnd);
  if ((start < 0) !== (end < 0) || (start >= 0 && (end < start ||
      markdown.indexOf(habitStart, start + 1) >= 0 || markdown.indexOf(habitEnd, end + 1) >= 0))) {
    throw new Error("日记中的习惯记录标记有冲突");
  }
  const saved = checkedHabits(markdown);
  if (checked) saved.add(habit);
  else saved.delete(habit);
  const lines = [...saved].map(name => "- " + name).join("\n");
  const block = habitStart + "\n" + (lines ? lines + "\n" : "") + habitEnd;
  if (start >= 0) return markdown.slice(0, start) + block + markdown.slice(end + habitEnd.length);
  const gap = markdown.endsWith("\n\n") ? "" : markdown.endsWith("\n") ? "\n" : "\n\n";
  return markdown + gap + "## 习惯打卡\n\n" + block + "\n";
}

function dailyQuote(markdown, day) {
  const tech = [];
  const animation = [];
  let entries = tech;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^#{1,2}\s+(.+?)\s*$/);
    if (heading) {
      if (heading[1] === "动画") {
        entries = animation;
        continue;
      }
      entries = tech;
    }
    const entry = line.match(/^-\s+(.+?)｜(.+)$/);
    if (entry && entry[1].trim() && entry[2].trim()) {
      entries.push([entry[1].trim(), entry[2].trim()]);
    }
  }
  if (tech.length && animation.length) {
    const group = day % 2 === 0 ? tech : animation;
    return group[Math.floor(day / 2) % group.length];
  }
  const group = tech.length ? tech : animation;
  return group[day % group.length];
}

class DashboardQuote extends MarkdownRenderChild {
  constructor(container, app) {
    super(container);
    this.app = app;
  }

  onload() {
    const { vault, workspace } = this.app;
    const row = this.containerEl.createDiv({ cls: "xiaolian-home-quote" });
    const line = row.createDiv({ cls: "xiaolian-quote-line" });
    const quoteText = line.createSpan({ cls: "xiaolian-quote-text" });
    const quoteSource = line.createSpan({ cls: "xiaolian-quote-source" });
    const openLibrary = row.createEl("button", {
      text: "打开句库", cls: "xiaolian-quote-open", attr: { type: "button" },
    });
    this.registerDomEvent(openLibrary, "click", () => void workspace.openLinkText(quotePath, "开始这里.md"));

    let generation = 0;
    let shownDay;
    const render = async () => {
      const current = ++generation;
      const day = localDay(new Date());
      shownDay = day;
      const file = vault.getFileByPath(quotePath);
      const markdown = file ? await vault.cachedRead(file).catch(() => "") : "";
      if (current !== generation) return;
      const quote = dailyQuote(markdown, day);
      quoteText.setText(quote?.[0] ?? "句库暂时没有可显示的句子。");
      quoteSource.setText(quote ? " —— " + quote[1] : "");
    };
    for (const event of ["create", "modify", "delete", "rename"]) {
      this.registerEvent(vault.on(event, (file, oldPath) => {
        if (file.path === quotePath || oldPath === quotePath) void render();
      }));
    }
    this.registerInterval(window.setInterval(() => {
      if (shownDay !== localDay(new Date())) void render();
    }, 1000));
    this.register(() => { generation++; });
    void render();
  }
}

function habitStats(history, habit) {
  const count = history.slice(0, 7).filter(day => day.has(habit)).length;
  let streak = 0;
  for (const day of history.slice(history[0]?.has(habit) ? 0 : 1)) {
    if (!day.has(habit)) break;
    streak++;
  }
  return { count, streak };
}

class DashboardDetails extends MarkdownRenderChild {
  constructor(container, plugin) {
    super(container);
    this.plugin = plugin;
  }

  onload() {
    const { vault, workspace } = this.plugin.app;
    const grid = this.containerEl.createDiv({ cls: "xiaolian-home-details" });
    const tasks = grid.createDiv({ cls: "xiaolian-weather" });
    tasks.createEl("h3", { text: "本周待办" });
    const taskList = tasks.createDiv({ cls: "xiaolian-task-list" });
    this.registerDomEvent(taskList, "click", event => {
      const target = event.target.closest("a[data-href]")?.getAttribute("data-href");
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      void workspace.openLinkText(target, "开始这里.md", event.metaKey || event.ctrlKey);
    });
    const habitCard = grid.createDiv({ cls: "xiaolian-weather" });
    habitCard.createEl("h3", { text: "习惯打卡" });
    const habitList = habitCard.createDiv({ cls: "xiaolian-habit-list" });
    const feedback = habitCard.createDiv({ attr: { role: "status" } });
    const read = async path => {
      const file = vault.getFileByPath(path);
      return file ? vault.cachedRead(file) : null;
    };
    const historyFor = async day => {
      const recent = await Promise.all(Array.from({ length: 7 }, (_, index) =>
        read(journalPath(day - index))));
      const history = recent.map(markdown => checkedHabits(markdown ?? ""));
      let continuing = habits.filter(habit => history.slice(history[0].has(habit) ? 0 : 1)
        .every(record => record.has(habit)));
      for (let offset = 7; continuing.length; offset++) {
        const markdown = await read(journalPath(day - offset));
        const record = checkedHabits(markdown ?? "");
        history.push(record);
        continuing = continuing.filter(habit => record.has(habit));
      }
      return history;
    };

    let generation = 0;
    let shownDay;
    let saving = false;
    const render = async () => {
      const current = ++generation;
      const day = localDay(new Date());
      shownDay = day;
      const [taskData, habitData] = await Promise.allSettled([
        read(taskPath), historyFor(day),
      ]);
      if (current !== generation) return;

      taskList.empty();
      if (taskData.status === "fulfilled" && taskData.value !== null) {
        for (const [label, items] of Object.entries(groupTasks(taskData.value, day))) {
          const details = taskList.createEl("details");
          details.open = items.length > 0 && label !== "无明确截止";
          const summary = details.createEl("summary");
          summary.createSpan({ text: label });
          summary.createSpan({ text: String(items.length), cls: "xiaolian-task-count" });
          if (!items.length) {
            details.createDiv({ text: "暂无事项", cls: "xiaolian-task-empty" });
            continue;
          }
          const list = details.createEl("ul");
          for (const item of items) {
            const li = list.createEl("li");
            const target = taskPath + "#^" + item.id;
            li.createEl("a", { cls: "internal-link", text: item.title,
              attr: { href: target, "data-href": target } });
            if (item.due) li.createSpan({ text: " · " + item.due, cls: "xiaolian-weather-muted" });
          }
        }
      } else {
        taskList.createEl("p", { text: "暂时无法读取待办卡。" });
      }

      habitList.empty();
      if (habitData.status === "fulfilled") {
        const history = habitData.value;
        const count = habits.filter(habit => history[0].has(habit)).length;
        habitList.createDiv({ text: "今日完成 " + count + " / " + habits.length, cls: "xiaolian-habit-total" });
        for (const habit of habits) {
          const row = habitList.createDiv({ cls: "xiaolian-habit-row" });
          const checked = history[0].has(habit);
          const button = row.createEl("button", { text: (checked ? "✓ " : "") + habit,
            attr: { "aria-pressed": String(checked) } });
          button.disabled = saving;
          const { count, streak } = habitStats(history, habit);
          row.createSpan({ text: "近 7 天 " + count + " 次 · 连续 " + streak + " 天",
            cls: "xiaolian-weather-muted" });
          button.addEventListener("click", async () => {
            if (saving) return;
            if (localDay(new Date()) !== day) {
              await render();
              return;
            }
            saving = true;
            for (const control of habitList.querySelectorAll("button")) control.disabled = true;
            feedback.setText("正在保存…");
            try {
              const path = journalPath(day);
              let journal = vault.getFileByPath(path);
              if (!journal) {
                const template = await read(dailyTemplate);
                if (template === null) throw new Error("找不到日记模板");
                const initial = template.replaceAll("{{date:YYYY-MM-DD}}", dayName(day));
                try {
                  journal = await vault.create(path, writeHabit(initial, habit, true));
                } catch (error) {
                  journal = vault.getFileByPath(path);
                  if (!journal) throw error;
                  await vault.process(journal, markdown => writeHabit(markdown, habit, true));
                }
              } else {
                await vault.process(journal, markdown => writeHabit(markdown, habit, !checked));
              }
              feedback.setText(checked ? "已取消打卡。" : "已打卡。");
            } catch (error) {
              feedback.setText("保存失败：" + error.message);
            } finally {
              saving = false;
              await render();
            }
          });
        }
      } else {
        habitList.createEl("p", { text: "暂时无法读取习惯记录。" });
      }

    };
    const relevant = path => path === taskPath || /^10 日记\/\d{4}-\d{2}-\d{2}\.md$/.test(path);
    for (const event of ["create", "modify", "delete", "rename"]) {
      this.registerEvent(vault.on(event, (file, oldPath) => {
        if (relevant(file.path) || relevant(oldPath)) void render();
      }));
    }
    this.registerInterval(window.setInterval(() => {
      if (shownDay !== localDay(new Date())) void render();
    }, 1000));
    this.register(() => { generation++; });
    void render();
  }
}

const overviewPath = "系统/工作台数据.md";
const overviewCards = [
  {
    title: "待办与收件箱",
    values: [/(未完成 [\d,]+ 项)/, /待核实 ([\d,]+) 项.*待整理 ([\d,]+) 条/],
    secondary: (pending, inbox) => "待核实 " + pending + " 项 · 待整理 " + inbox + " 条",
    detail: "![[系统/工作台数据#统计]]\n\n[[系统/状态卡-待办跟进|打开待办卡]] · [[00 收件箱/收件箱|打开收件箱]]",
  },
  {
    title: "知识库体检",
    values: [/\*\*([\d,]+)\*\* 处链接已扫描/, /\*\*([\d,]+)\*\* 处待核查/],
    primary: value => value + " 处链接",
    secondary: count => count + " 处待核查",
    detail: "![[系统/工作台数据#体检摘要]]\n\n[[系统/工作台-资料库#链接检查|全库链接检查]] · [[系统/工作台-资料库#日记活动|日记活动]]",
  },
  {
    title: "运行与额度",
    values: [/\[\[系统\/状态卡-微信日报\|微信日报\]\] · ([^\r\n]+)/],
    secondary: () => "微信日报 · 最近记录",
    detail: "![[系统/工作台数据#运行摘要]]\n\n![[系统/工作台-运行记录#Codex 额度]]\n\n![[系统/DeepSeek API 余额]]\n\n[[系统/工作台-运行记录|打开运行记录]]",
  },
];

class OverviewDetail extends Modal {
  constructor(app, card) {
    super(app);
    this.card = card;
  }

  onOpen() {
    this.setTitle(this.card.title);
    this.contentEl.addClass("markdown-rendered");
    this.renderChild = new MarkdownRenderChild(this.contentEl);
    this.renderChild.load();
    void MarkdownRenderer.render(this.app, this.card.detail, this.contentEl,
      "开始这里.md", this.renderChild).catch(() => {
      if (this.renderChild) this.contentEl.setText("暂时无法显示详情。");
    });
  }

  onClose() {
    this.renderChild?.unload();
    this.renderChild = null;
    this.contentEl.empty();
  }
}

class Overview extends MarkdownRenderChild {
  constructor(element, app) {
    super(element);
    this.app = app;
  }

  onload() {
    const { vault } = this.app;
    const grid = this.containerEl.createDiv({ cls: "xiaolian-overview" });
    const slots = overviewCards.map(card => {
      const button = grid.createEl("button", { cls: "xiaolian-overview-card",
        attr: { type: "button", "aria-haspopup": "dialog" } });
      button.createSpan({ text: card.title, cls: "xiaolian-overview-title" });
      const metric = button.createSpan({ text: "—", cls: "xiaolian-overview-metric" });
      const summary = button.createSpan({ cls: "xiaolian-overview-summary" });
      button.createSpan({ text: "查看详情 →", cls: "xiaolian-overview-action" });
      this.registerDomEvent(button, "click", () => new OverviewDetail(this.app, card).open());
      return { card, metric, summary };
    });
    let revision = 0;
    const update = async () => {
      const current = ++revision;
      const file = vault.getFileByPath(overviewPath);
      const markdown = file ? await vault.cachedRead(file).catch(() => "") : "";
      if (current !== revision) return;
      for (const { card, metric, summary } of slots) {
        const [primary, secondary] = card.values.map(pattern => markdown.match(pattern)?.slice(1));
        metric.setText(primary ? (card.primary?.(...primary) ?? primary[0]) : "暂无数据");
        summary.setText(primary ? card.secondary(...(secondary ?? (card.values.length === 1 ? [] : ["—", "—"]))) : "等待工作台更新");
      }
    };
    for (const event of ["create", "modify", "delete", "rename"]) {
      this.registerEvent(vault.on(event, (file, previousPath) => {
        if (file.path === overviewPath || previousPath === overviewPath) void update();
      }));
    }
    this.register(() => { revision++; });
    void update();
  }
}

module.exports = class HomeWeather extends Plugin {
  async onload() {
    this.registerMarkdownCodeBlockProcessor("xiaolian-home-quote", (_, element, context) => {
      if (context.sourcePath === "开始这里.md") context.addChild(new DashboardQuote(element, this.app));
    });
    this.registerMarkdownCodeBlockProcessor("xiaolian-home-details", (_, element, context) => {
      if (context.sourcePath === "开始这里.md") {
        context.addChild(new DashboardDetails(element, this));
      }
    });
    this.registerMarkdownCodeBlockProcessor("xiaolian-home-overview", (_, element, context) => {
      if (context.sourcePath === "开始这里.md") context.addChild(new Overview(element, this.app));
    });
    this.listeners = new Set();
    const cache = await this.loadData();
    this.weather = validWeather(cache?.weather) ? cache.weather : null;
    this.registerMarkdownCodeBlockProcessor("xiaolian-home-weather", (_, element, context) => {
      if (context.sourcePath === "开始这里.md") {
        context.addChild(new WeatherCard(element, this));
      }
    });
  }

  notify() {
    for (const render of this.listeners) render();
  }

  refresh(force = false) {
    if (this.pending || (!force && Date.now() - (this.lastAttempt ?? 0) < refreshMs)) return;
    this.lastAttempt = Date.now();
    this.pending = this.fetchWeather().finally(() => {
      this.pending = null;
      this.notify();
    });
    this.notify();
  }

  async fetchWeather() {
    try {
      const response = await requestUrl({ url: endpoint });
      const weather = response.json.current;
      if (!validWeather(weather)) throw new Error("Invalid current weather");
      this.weather = weather;
      this.failed = false;
    } catch {
      this.failed = true;
      return;
    }
    try {
      await this.saveData({ weather: this.weather });
    } catch (error) {
      console.warn("Could not save the home weather cache", error);
    }
  }
};
