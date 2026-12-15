import { chromium } from "playwright";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isolateBrowser } from "./verify-isolation.mjs";

const baseUrl = process.env.MIND_ATLAS_URL ?? "http://127.0.0.1:5173";
const testScope = process.env.MIND_ATLAS_BOARD_TEST ?? "all";
const screenshotDir = process.env.MIND_ATLAS_BOARD_SCREENSHOT_DIR;
const mobileViewport = parseViewport(process.env.MIND_ATLAS_BOARD_VIEWPORT) ?? { width: 390, height: 844 };
const browser = isolateBrowser(await chromium.launch({ headless: true }));

const fixtures = {
  shogi: {
    name: "fixture.kif",
    content: "#KIF version=2.0\n\n手合割：平手\n\n手数----指手---------\n   1 ７六歩(77)\n   2 ３四歩(33)\n   3 ２二角成(88)\n   4 同　銀(31)\n",
    viewer: ".shogi-viewer",
    exportMarker: "手数----指手",
  },
  chess: {
    name: "fixture.pgn",
    content: "[Event \"Mind Atlas board UI\"]\n[Result \"*\"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 *",
    viewer: ".chess-viewer",
    exportMarker: "[Event",
  },
  go: {
    name: "fixture.sgf",
    content: "(;GM[1]FF[4]SZ[9]GN[Mind Atlas board UI];B[dd](;W[cc])(;W[ee]))",
    viewer: ".go-viewer",
    exportMarker: "GM[1]",
  },
};

try {
  if (testScope === "all" || testScope === "shogi") await verifyShogi();
  if (testScope === "all" || testScope === "shogi-candidates") await verifyShogiCandidateBranches();
  if (testScope === "all" || testScope === "branch-replay") await verifyBranchReplayControls();
  if (testScope === "all" || testScope === "chess") await verifyChess();
  if (testScope === "all" || testScope === "chess-special") await verifyChessSpecialMoves();
  if (testScope === "all" || testScope === "go") await verifyGo();
  if (testScope === "all" || testScope === "go-ko") await verifyGoKo();
  if (testScope === "all" || testScope === "spatial-navigation") await verifySpatialBackgroundNavigation();
  if (testScope === "all" || testScope === "promotion") await verifyPromotionChoiceFits();
  if (testScope === "all" || testScope === "arrow-scale") await verifyCandidateArrowScale();
  if (testScope === "all" || testScope === "light-contrast") await verifyLightThemeContrast();
  if (testScope === "all" || testScope === "merge-dialog") await verifyMergeDialogLayout();
  if (testScope === "all" || testScope === "mobile") {
    for (const mode of ["shogi", "chess", "go"]) await verifyMobileLayout(mode);
  } else if (testScope.startsWith("mobile-")) {
    const mode = testScope.slice("mobile-".length);
    if (!["shogi", "chess", "go"].includes(mode)) throw new Error(`Unknown mobile board test scope: ${testScope}`);
    await verifyMobileLayout(mode);
  }
  console.log("verify:board-ui:passed shogi-chess-go desktop-and-mobile");
} finally {
  await browser.close();
}

async function createPage({ width = 1280, height = 900, mobile = false } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const now = new Date().toISOString();
    const fields = {
      author: "human", status: "waiting", texture: "speckled", attachments: [], createdAt: now, updatedAt: now,
      nextDecision: "", tags: [], position: [0, 0, 0], color: "#94a3ff", radius: 48,
    };
    const root = { id: "atlas-root", kind: "root", nodeType: "note", title: "Board fixture", subtitle: "Board fixture", body: "", summary: "", ...fields, radius: 80, children: [] };
    window.localStorage.setItem("mind-atlas-notebook-v2", JSON.stringify(root));
    window.localStorage.setItem("mind-atlas-onboarding-v1", JSON.stringify({
      version: 1, firstRun: false, rootNodeCreated: true, nodeEditorOpened: true, nodeEditCompleted: true,
      nodeCountReached: true, pan: true, zoom: true, nodeDrag: true, childNodeCreated: true,
      spaceBasicsCompleted: true, basicCompleted: true, aiUnlocked: false, titlePromptApplied: true,
      startedAt: now, completedAt: now,
    }));
  });
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.waitForSelector("canvas");
  return { context, page };
}

async function importFixture(page, mode) {
  const fixture = fixtures[mode];
  await importRecord(page, fixture.name, fixture.content, fixture.viewer);
}

async function importRecord(page, name, content, viewer) {
  await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
  await expandBoardMenu(page);
  const extension = name.slice(name.lastIndexOf("."));
  const input = page.locator(`input[type="file"][accept*="${extension}"]`);
  await input.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
  await page.locator(viewer).waitFor({ state: "visible", timeout: 15_000 });
}

async function verifyBoardExport(page, mode) {
  const fixture = fixtures[mode];
  const extension = fixture.name.slice(fixture.name.lastIndexOf("."));
  const format = extension.slice(1).toUpperCase();
  await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
  await expandBoardMenu(page);
  // The control names the file it writes in its detail line rather than in its
  // label, so the label is now just "Export".
  const exportButton = page.getByRole("button", { name: new RegExp(`(?:^Export|エクスポート)\\s*\\${extension}`, "i") });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    exportButton.click(),
  ]);
  if (!download.suggestedFilename().toLowerCase().endsWith(extension)) {
    throw new Error(`${mode} export used the wrong file extension: ${download.suggestedFilename()}`);
  }
  const downloadPath = await download.path();
  if (!downloadPath) throw new Error(`${mode} export did not produce a readable download.`);
  const content = await readFile(downloadPath, "utf8");
  if (!content.includes(fixture.exportMarker)) throw new Error(`${mode} export did not contain a valid record marker.`);
}

function activeFocusPanel(page) {
  return page.locator(".focus-panel.is-board-game-panel:not(.is-hidden)");
}

async function assertDesktopBoardFocusCenter(page, mode, expectedTitle = null) {
  const universe = await page.locator(".universe-shell").boundingBox();
  const titleBox = await page.locator(".universe-shell [data-node-id]").evaluateAll((elements, titleValue) => {
    const target = titleValue
      ? elements.find((element) => ("value" in element ? element.value : element.textContent)?.trim() === titleValue)
      : elements.find((element) => element.dataset.selected === "true")
        ?? elements.find((element) => ("value" in element ? element.value : element.textContent)?.trim());
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }, expectedTitle);
  if (!universe || !titleBox) throw new Error(`${mode} desktop board focus title is missing.`);
  const titleCenterX = titleBox.x + titleBox.width / 2;
  const universeCenterX = universe.x + universe.width / 2;
  if (Math.abs(titleCenterX - universeCenterX) > Math.max(18, universe.width * 0.08)) {
    throw new Error(`${mode} desktop board focus is horizontally offset: ${JSON.stringify({ titleCenterX, universeCenterX, universe })}`);
  }
}

async function assertBoardModeLayout(page, mode, mobile) {
  const app = page.locator(`main[data-notebook-mode="${mode}"].is-board-game-mode`);
  await app.waitFor();
  const panel = activeFocusPanel(page);
  const board = await panel.locator(".panel-preview-area").boundingBox();
  const text = mobile ? null : await panel.locator(".panel-text-section").boundingBox();
  const universe = await page.locator(".universe-shell").boundingBox();
  if (!board || (!mobile && !text) || !universe) throw new Error(`${mode} board layout did not render all fixed regions.`);
  if (!mobile && board.x <= text.x + text.width) throw new Error(`${mode} desktop board is not to the right of the editor.`);
  if (!mobile && board.width < page.viewportSize().width * 0.42) throw new Error(`${mode} desktop board is narrower than the reserved right region.`);
  if (mobile && board.y <= page.viewportSize().height * 0.2) throw new Error(`${mode} mobile board is not anchored to the lower region.`);
  if (mobile && board.width < page.viewportSize().width - 28) throw new Error(`${mode} mobile board does not use the available width.`);
  if (mobile && universe.y + universe.height > board.y + 2) throw new Error(`${mode} mobile universe overlaps the board region.`);
  if (board.height < 180) throw new Error(`${mode} board region is too short: ${board.height}`);
  const addSibling = page.locator(".operation-panel-desktop button[aria-label='Add sibling']");
  if (await addSibling.count() && await addSibling.first().isEnabled()) {
    throw new Error(`${mode} root-level sibling creation is not disabled in board mode.`);
  }
  await assertBoardControlsVisible(page, mode, board);
  return { board, text, universe };
}

async function verifyShogi() {
  const { context, page } = await createPage({ width: 1440, height: 900 });
  try {
    await importFixture(page, "shogi");
    await verifyBoardExport(page, "shogi");
    await assertBoardModeLayout(page, "shogi", false);
    await assertDesktopBoardFocusCenter(page, "shogi");
    await verifyBoardChildBodyPreview(page, "shogi");
    await assertDesktopInputLayer(page);
    await captureScreenshot(page, "shogi-desktop");
    await expectTexts(page.locator(".shogi-file-coordinates span"), ["9", "8", "7", "6", "5", "4", "3", "2", "1"], "shogi files");
    await expectTexts(page.locator(".shogi-rank-coordinates span"), ["一", "二", "三", "四", "五", "六", "七", "八", "九"], "shogi ranks");
    if (await page.locator(".shogi-candidate-arrow-hit").count() !== 1) throw new Error("Shogi root candidate arrow is not marked on the board.");
    const firstMoveLabel = await page.locator(".shogi-variations button").first().textContent();
    if (!firstMoveLabel?.includes("７六歩") || /[?�]/.test(firstMoveLabel)) throw new Error(`Shogi UTF-8 move label is corrupted: ${firstMoveLabel}`);
    // Existing moves must be reachable through the same board interaction as
    // newly created moves; the candidate marker must not capture the target.
    await playShogiMove(page, { fromColumn: 2, fromRow: 6, toColumn: 2, toRow: 5 });
    await page.locator(".shogi-viewer-position").filter({ hasText: "1手目" }).waitFor();
    await page.getByRole("button", { name: "一手戻る" }).click();
    await page.locator(".shogi-viewer-position").filter({ hasText: "開始局面" }).waitFor();

    for (let ply = 1; ply <= 4; ply += 1) {
      await page.getByRole("button", { name: "一手進む" }).click();
      await page.locator(".shogi-viewer-position").filter({ hasText: `${ply}手目` }).waitFor();
    }
    if (await page.locator('.shogi-hand-host sg-hp-wrap[data-nb="1"]').count() !== 2) {
      throw new Error("Captured shogi pieces are not visible in both hands.");
    }
    if (await page.locator(".shogi-board-host sq.last-dest").count() !== 2) throw new Error("Shogi last move highlight is missing.");

    const senteBishop = await page.locator(".shogi-hand-host").nth(1).locator("piece.bishop").boundingBox();
    const shogiBoard = await page.locator(".shogi-board-host").boundingBox();
    if (!senteBishop || !shogiBoard) throw new Error("Sente captured bishop is not available for a legal drop.");
    await dragBetween(page, centerOf(senteBishop), {
      x: shogiBoard.x + shogiBoard.width / 2,
      y: shogiBoard.y + shogiBoard.height / 2,
    });
    await page.locator(".shogi-viewer-position").filter({ hasText: "5手目" }).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "一手戻る" }).click();
    await page.locator(".shogi-viewer-position").filter({ hasText: "4手目" }).waitFor();

    await page.getByRole("button", { name: "先手と後手を入れ替える" }).click();
    await expectTexts(page.locator(".shogi-file-coordinates span"), ["1", "2", "3", "4", "5", "6", "7", "8", "9"], "flipped shogi files");
    await expectTexts(page.locator(".shogi-rank-coordinates span"), ["九", "八", "七", "六", "五", "四", "三", "二", "一"], "flipped shogi ranks");
    const flipTransforms = await page.evaluate(() => ({
      sente: getComputedStyle(document.querySelector(".shogi-board-host piece.sente"), "::before").transform,
      gote: getComputedStyle(document.querySelector(".shogi-board-host piece.gote"), "::before").transform,
    }));
    if (flipTransforms.sente === "none" || flipTransforms.gote !== "none") throw new Error(`Shogi piece orientation did not flip: ${JSON.stringify(flipTransforms)}`);
    await page.getByRole("button", { name: "先手と後手を入れ替える" }).click();

    await playShogiMove(page, { fromColumn: 7, fromRow: 6, toColumn: 7, toRow: 5 });
    await page.locator(".shogi-viewer-position").filter({ hasText: "5手目" }).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "一手戻る" }).click();
    await page.locator(".shogi-viewer-position").filter({ hasText: "4手目" }).waitFor();
    if (await page.locator(".shogi-candidate-arrow-hit").count() !== 2) throw new Error("Shogi drop and move branches are not both marked as candidates.");
    // The arrow is aimed from the hand piece but starts clear of it, so what is
    // checked is the direction it leaves by and the gap it leaves behind.
    const dropArrowAlignment = await page.evaluate(() => {
      const shell = document.querySelector(".shogi-board-shell")?.getBoundingClientRect();
      const handPiece = document.querySelectorAll(".shogi-hand-host")[1]?.querySelector("piece.bishop")?.getBoundingClientRect();
      const arrow = document.querySelector(".shogi-drop-arrow-overlay line");
      const boardWidth = document.querySelector(".shogi-board-frame")?.getBoundingClientRect().width ?? 0;
      if (!shell || !handPiece || !arrow || !boardWidth) return null;
      const source = { x: Number(arrow.getAttribute("x1")), y: Number(arrow.getAttribute("y1")) };
      const target = { x: Number(arrow.getAttribute("x2")), y: Number(arrow.getAttribute("y2")) };
      const centre = { x: handPiece.left + handPiece.width / 2 - shell.left, y: handPiece.top + handPiece.height / 2 - shell.top };
      const square = boardWidth / 9;
      const gap = Math.hypot(source.x - centre.x, source.y - centre.y);
      // How far the start sits off the line from the hand piece to the square.
      const run = Math.hypot(target.x - centre.x, target.y - centre.y);
      const drift = run
        ? Math.abs((target.x - centre.x) * (centre.y - source.y) - (centre.x - source.x) * (target.y - centre.y)) / run
        : Number.POSITIVE_INFINITY;
      return {
        gapSquares: gap / square,
        driftPx: drift,
        strokeWidth: Number.parseFloat(getComputedStyle(arrow).strokeWidth),
        boardWidth,
      };
    });
    if (
      !dropArrowAlignment
      || Math.abs(dropArrowAlignment.gapSquares - 1 / 3) > 0.06
      || dropArrowAlignment.driftPx > 2
      || dropArrowAlignment.strokeWidth > dropArrowAlignment.boardWidth / 90 + 0.5
    ) {
      throw new Error(`Shogi drop arrow is not aimed from the displayed hand piece: ${JSON.stringify(dropArrowAlignment)}`);
    }

    await page.getByRole("button", { name: "Go to parent layer" }).click();
    await page.locator(".shogi-viewer-position").filter({ hasText: "3手目" }).waitFor();
    await assertBoardMenuIsSimplified(page);
  } finally {
    await context.close();
  }
}

/**
 * A candidate arrow points at a square; it must not bury it.
 *
 * SVG marker units default to the stroke width, so the arrowhead was drawn
 * seven times the line and covered 70% of a square - the piece it pointed at
 * disappeared under it. An arrow that starts in a hand tray is drawn by a
 * second overlay in pixels rather than board units, and its head had drifted to
 * a tenth of that. Both are stated in squares now, so both are measured here.
 */
async function verifyCandidateArrowScale() {
  const { context, page } = await createPage({ width: 1280, height: 900 });
  try {
    const source = "手合割：平手\n手数----指手---------消費時間--\n   1 ７六歩(77)   ( 0:00/00:00:00)\n   2 ３四歩(33)   ( 0:00/00:00:00)\n   3 ２二角成(88) ( 0:00/00:00:00)\n   4 同　銀(31)   ( 0:00/00:00:00)\n   5 ４五角打     ( 0:00/00:00:00)\n   6 ３三銀(22)   ( 0:00/00:00:00)\n   7 ３四角(45)   ( 0:00/00:00:00)\n";
    await importRecord(page, "arrows.kif", source, ".shogi-viewer");
    const headPercent = () => page.evaluate(() => {
      const board = document.querySelector(".shogi-board-host")?.getBoundingClientRect();
      const square = board ? board.width / 9 : 0;
      const measure = (marker, unitsPerSquare) => {
        if (!marker) return null;
        const width = Number.parseFloat(marker.getAttribute("markerWidth"));
        // Marker units are stroke widths unless the marker opts out, and the
        // arrows are stroked at 10 of the 100 units a square spans.
        const scale = marker.getAttribute("markerUnits") === "userSpaceOnUse" ? 1 : 10;
        return Math.round(((width * scale) / unitsPerSquare) * 100);
      };
      return {
        board: measure(document.querySelector(".shogi-candidate-arrows marker"), 100),
        drop: measure(document.querySelector(".shogi-drop-arrow-overlay marker"), square),
      };
    });

    // Walk the main line until the continuation is a drop, so both overlays are
    // on screen at once and can be compared against each other.
    let atDrop = await headPercent();
    for (let step = 0; step < 8 && atDrop.drop === null; step += 1) {
      await page.getByRole("button", { name: "一手進む" }).click();
      await page.waitForTimeout(350);
      atDrop = await headPercent();
    }
    if (atDrop.drop === null) throw new Error("The drop fixture produced no hand-to-board arrow.");
    if (atDrop.board !== atDrop.drop) {
      throw new Error(`A hand arrow is not the size of a board arrow: ${JSON.stringify(atDrop)}`);
    }
    for (const [name, percent] of Object.entries(atDrop)) {
      if (!(percent > 10 && percent <= 35)) {
        throw new Error(`The ${name} arrowhead is ${percent}% of a square, which hides the square it points at.`);
      }
    }

    // The shaft was never given a stroke, so a hand arrow was a head with
    // nothing behind it, and the overlay shared the marker layer and lost the
    // tie on DOM order, so even the head sat behind the marker.
    const drawn = await page.evaluate(() => {
      const line = document.querySelector(".shogi-drop-arrow-overlay line");
      const overlay = document.querySelector(".shogi-drop-arrow-overlay");
      const markers = document.querySelector(".shogi-candidate-overlay");
      if (!line || !overlay) return null;
      const box = line.getBoundingClientRect();
      return {
        stroke: getComputedStyle(line).stroke,
        length: Math.round(Math.hypot(box.width, box.height)),
        overlayLayer: Number(getComputedStyle(overlay).zIndex),
        markerLayer: Number(getComputedStyle(markers).zIndex),
      };
    });
    if (!drawn) throw new Error("The hand-to-board arrow lost its line.");
    if (drawn.stroke === "none" || drawn.stroke === "rgba(0, 0, 0, 0)") {
      throw new Error(`The hand-to-board arrow has an invisible shaft: ${JSON.stringify(drawn)}`);
    }
    if (drawn.length < 40) throw new Error(`The hand-to-board arrow has no length: ${JSON.stringify(drawn)}`);
    if (!(drawn.overlayLayer > drawn.markerLayer)) {
      throw new Error(`The hand-to-board arrow is drawn behind the destination marker: ${JSON.stringify(drawn)}`);
    }
    // Both ends stop a third of a square short of the piece centres, so the
    // piece an arrow starts from and the square it points at stay readable, and
    // the shaft is half transparent because it crosses squares it is not about.
    const clearance = async (selector, label) => {
      const measured = await page.evaluate(({ arrowSelector, head }) => {
        const line = document.querySelector(arrowSelector);
        const marker = document.querySelector(".shogi-candidate-arrow-hit");
        const board = document.querySelector(".shogi-board-host")?.getBoundingClientRect();
        if (!line || !marker || !board) return null;
        const matrix = line.getScreenCTM();
        const start = line.getPointAtLength(0).matrixTransform(matrix);
        const shaftEnd = line.getPointAtLength(line.getTotalLength()).matrixTransform(matrix);
        const target = marker.getBoundingClientRect();
        const centre = { x: target.left + target.width / 2, y: target.top + target.height / 2 };
        const square = board.width / 9;
        // The line stops at the head's base, so the tip is one head further on.
        const run = Math.hypot(shaftEnd.x - start.x, shaftEnd.y - start.y);
        const tip = {
          x: shaftEnd.x + ((shaftEnd.x - start.x) / run) * head * square,
          y: shaftEnd.y + ((shaftEnd.y - start.y) / run) * head * square,
        };
        const round = (value) => Math.round((value / square) * 100) / 100;
        return {
          tipGap: round(Math.hypot(tip.x - centre.x, tip.y - centre.y)),
          shaftGap: round(Math.hypot(shaftEnd.x - centre.x, shaftEnd.y - centre.y)),
          alpha: Number((getComputedStyle(line).stroke.match(/[\d.]+\)$/) ?? ["1)"])[0].replace(")", "")),
        };
      }, { arrowSelector: selector, head: 0.3 });
      if (!measured) throw new Error(`Could not measure the ${label} arrow against its destination.`);
      if (Math.abs(measured.tipGap - 1 / 3) > 0.06) {
        throw new Error(`The ${label} arrow tip does not stop a third of a square short: ${JSON.stringify(measured)}`);
      }
      // A shaft drawn to the tip would poke out along the head's slopes and past
      // its point, so it has to stop a whole head behind the tip.
      if (Math.abs(measured.shaftGap - measured.tipGap - 0.3) > 0.04) {
        throw new Error(`The ${label} arrow shaft runs into its head: ${JSON.stringify(measured)}`);
      }
      if (Math.abs(measured.alpha - 0.5) > 0.01) {
        throw new Error(`The ${label} arrow shaft is not half transparent: ${JSON.stringify(measured)}`);
      }
      return measured;
    };
    const dropGap = await clearance(".shogi-drop-arrow-overlay line", "hand");

    // Two moves on, the continuation is an ordinary move, so the board overlay
    // can be held to the same clearance.
    for (let step = 0; step < 2; step += 1) {
      await page.getByRole("button", { name: "一手進む" }).click();
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(400);
    const boardGap = await clearance(".shogi-candidate-arrows line", "board");
    console.log(
      `verify:board-ui:candidate-arrow-scale:passed head=${atDrop.board}% of a square,`
      + ` tip=${boardGap.tipGap}/${dropGap.tipGap} squares short, shaft alpha=${boardGap.alpha}`,
    );
  } finally {
    await context.close();
  }
}

/**
 * Board surfaces have to be readable in the light theme too.
 *
 * They were all drawn against the dark background they shipped with, and the
 * failures that followed were the same failure three times: pale text kept its
 * colour while its ground turned white. Contrast is measurable, so it is
 * measured rather than looked at - anything at or below about 2:1 is the
 * white-on-white case, and 3.5 leaves room for the muted labels that are
 * meant to sit back.
 */
async function verifyLightThemeContrast() {
  const { context, page } = await createPage({ width: 1280, height: 900 });
  try {
    await importRecord(page, "contrast.kif", fixtures.shogi.content, ".shogi-viewer");
    await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
    await expandBoardMenu(page);
    await page.getByRole("button", { name: "白", exact: true }).click();
    await page.waitForTimeout(400);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);

    const selectors = [
      ".shogi-viewer-label",
      ".shogi-viewer-position",
      ".shogi-viewer-icon",
      ".shogi-hand-host sg-hand piece",
      ".board-variation-label",
      ".node-title-input",
      ".node-body-input",
    ];
    const results = await page.evaluate((list) => {
      const parse = (value) => {
        const parts = (value.match(/[\d.]+/g) ?? []).map(Number);
        return parts.length >= 3 ? { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 } : null;
      };
      const over = (top, bottom) => ({
        r: top.r * top.a + bottom.r * (1 - top.a),
        g: top.g * top.a + bottom.g * (1 - top.a),
        b: top.b * top.a + bottom.b * (1 - top.a),
        a: 1,
      });
      const luminance = ({ r, g, b }) => {
        const channel = (value) => {
          const scaled = value / 255;
          return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
      };
      const groundOf = (element) => {
        const layers = [];
        for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
          const background = parse(getComputedStyle(node).backgroundColor);
          if (background && background.a > 0) layers.push(background);
          if (background && background.a >= 0.999) break;
        }
        let ground = { r: 255, g: 255, b: 255, a: 1 };
        for (const layer of layers.reverse()) ground = over(layer, ground);
        return ground;
      };
      return list.map((selector) => {
        const element = document.querySelector(selector);
        if (!element) return { selector, missing: true };
        const style = getComputedStyle(element);
        const ground = groundOf(element);
        const text = over(parse(style.color) ?? { r: 0, g: 0, b: 0, a: 1 }, ground);
        const [light, dark] = [luminance(text), luminance(ground)].sort((a, b) => b - a);
        return { selector, ratio: Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100 };
      });
    }, selectors);

    const missing = results.filter((item) => item.missing).map((item) => item.selector);
    if (missing.length) throw new Error(`Light-theme contrast check found no ${missing.join(", ")}`);
    const failed = results.filter((item) => item.ratio < 3.5);
    if (failed.length) {
      throw new Error(`Light theme leaves board text unreadable: ${JSON.stringify(failed)}`);
    }
    const worst = results.reduce((low, item) => (item.ratio < low.ratio ? item : low));
    console.log(`verify:board-ui:light-contrast:passed worst=${worst.ratio}:1 (${worst.selector})`);
  } finally {
    await context.close();
  }
}

/**
 * The promotion choice has to be readable wherever the move lands.
 *
 * It used to be anchored above the destination square, which put it outside the
 * board - and behind the board's own clipping - for exactly the squares
 * promotions happen on. Centring it is what fixed that, so the assertion is
 * that it sits in the middle of the board and inside it, at a phone width where
 * there is least room to spare.
 */
async function verifyPromotionChoiceFits() {
  const { context, page } = await createPage({ width: 485, height: 858 });
  try {
    const source = "#KIF version=2.0\n手合割：平手\n\n手数----指手---------\n   1 ７六歩(77)\n   2 ３四歩(33)\n";
    await importRecord(page, "promotion.kif", source, ".shogi-viewer");
    await page.getByRole("button", { name: "現在の分岐の末端へ進む" }).click().catch(() => {});
    await page.waitForTimeout(400);
    const board = await page.locator(".shogi-board-host").boundingBox();
    const at = (file, rank) => ({
      x: board.x + ((9 - file + 0.5) / 9) * board.width,
      y: board.y + ((rank - 0.5) / 9) * board.height,
    });
    await page.mouse.click(at(8, 8).x, at(8, 8).y);
    await page.waitForTimeout(200);
    await page.mouse.click(at(2, 2).x, at(2, 2).y);
    const choices = page.locator("sg-promotion-choices");
    await choices.waitFor({ timeout: 10_000 });
    const geometry = await page.evaluate(() => {
      const choice = document.querySelector("sg-promotion-choices")?.getBoundingClientRect();
      const host = document.querySelector(".shogi-board-host")?.getBoundingClientRect();
      if (!choice || !host) return null;
      return {
        inside: choice.top >= host.top && choice.left >= host.left && choice.right <= host.right && choice.bottom <= host.bottom,
        offsetX: Math.round(choice.left + choice.width / 2 - (host.left + host.width / 2)),
        offsetY: Math.round(choice.top + choice.height / 2 - (host.top + host.height / 2)),
        width: Math.round(choice.width),
        height: Math.round(choice.height),
      };
    });
    if (!geometry) throw new Error("The promotion choice never appeared.");
    if (!geometry.inside) throw new Error(`The promotion choice is clipped by the board: ${JSON.stringify(geometry)}`);
    if (Math.abs(geometry.offsetX) > 1 || Math.abs(geometry.offsetY) > 1) {
      throw new Error(`The promotion choice is anchored to a square again: ${JSON.stringify(geometry)}`);
    }
    if (geometry.height < 44) throw new Error(`The promotion choice is too small to tap: ${JSON.stringify(geometry)}`);
    console.log(`verify:board-ui:promotion-choice:passed ${geometry.width}x${geometry.height}`);
  } finally {
    await context.close();
  }
}

/**
 * The merge dialog leads with what people actually operate: the record to merge
 * in, then the merge button. The starting-point choice is set once and is
 * parked at the bottom, defaulting to the shared-position anchor.
 */
async function verifyMergeDialogLayout() {
  const { context, page } = await createPage({ width: 1440, height: 900 });
  try {
    await importFixture(page, "shogi");
    await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
    await page.getByRole("button", { name: /棋譜をマージ|Merge .* record/ }).first().click();
    const dialog = page.locator(".board-record-dialog");
    await dialog.waitFor({ state: "visible", timeout: 10_000 });

    const strategy = dialog.locator(".board-record-merge-strategy");
    await strategy.waitFor({ state: "visible" });
    const checked = await strategy.locator("input[type=radio]:checked").getAttribute("value");
    if (checked !== "deepest-common-position") {
      throw new Error(`Merge dialog defaulted to ${checked} instead of the shared-position anchor.`);
    }

    const order = await dialog.locator(".board-record-dialog-body > *").evaluateAll((blocks) =>
      blocks.map((block) => block.className.split(" ")[0]),
    );
    if (order[0] !== "board-record-source-section") {
      throw new Error(`Merge dialog does not lead with the record input: ${JSON.stringify(order)}`);
    }
    if (order.at(-1) !== "board-record-merge-strategy") {
      throw new Error(`Merge starting point is not the last block: ${JSON.stringify(order)}`);
    }

    // The merge button has to sit above the options, not below them.
    const mergeButton = dialog.getByRole("button", { name: /この棋譜にマージ|Merge into this record/ });
    const buttonBox = await mergeButton.boundingBox();
    const strategyBox = await strategy.boundingBox();
    if (!buttonBox || !strategyBox || buttonBox.y >= strategyBox.y) {
      throw new Error("Merge dialog puts the starting-point choice above the merge button.");
    }

    await verifyMergedBranchIsRetraced(page, dialog);
    console.log("verify:board-ui:merge-dialog:passed");
  } finally {
    await context.close();
  }
}

/**
 * Merge a record that branches away at the third move, then walk back to the
 * fork and forward again. The merged branch is the second variation, so a
 * forward step that fell back to record order would land on the original line.
 */
async function verifyMergedBranchIsRetraced(page, dialog) {
  // Carries a real header, because the header is what the merge has to write
  // into the branch node's body.
  const source = "#KIF version=2.0\n開始日時：2026/03/14 20:00:00\n場所：将棋ウォーズ\n先手：さとう\n後手：すずき\n手合割：平手\n\n手数----指手---------\n   1 ７六歩(77)\n   2 ３四歩(33)\n   3 ２六歩(27)\n   4 ８四歩(83)\n";
  await dialog.locator("textarea").fill(source);
  await dialog.getByRole("button", { name: /この棋譜にマージ|Merge into this record/ }).click();
  await dialog.waitFor({ state: "detached", timeout: 15_000 });
  await page.locator(".shogi-viewer-position").filter({ hasText: "4手目" }).waitFor({ timeout: 10_000 });

  await page.getByRole("button", { name: "一手戻る" }).click();
  await page.locator(".shogi-viewer-position").filter({ hasText: "3手目" }).waitFor();
  const mergedMove = await selectedNodeTitle(page);
  if (!mergedMove) throw new Error("The merged branch did not become the focused move.");

  await page.getByRole("button", { name: "一手戻る" }).click();
  await page.locator(".shogi-viewer-position").filter({ hasText: "2手目" }).waitFor();
  const forkMove = await settledSelectedNodeTitle(page, mergedMove);
  const variations = await page.locator(".shogi-variations button").allTextContents();
  if (variations.length !== 2) throw new Error(`The merge did not produce a fork: ${JSON.stringify(variations)}`);
  if (variations[0].trim() === mergedMove) {
    throw new Error("The merged branch is already first, so this does not exercise the record-order fallback.");
  }

  await page.getByRole("button", { name: "一手進む" }).click();
  await page.locator(".shogi-viewer-position").filter({ hasText: "3手目" }).waitFor();
  const afterForward = await settledSelectedNodeTitle(page, forkMove);
  if (afterForward !== mergedMove) {
    throw new Error(`Stepping forward after a merge left the branch: expected ${mergedMove}, got ${afterForward}.`);
  }

  // The source header is a note about this move, so it belongs in the body the
  // editor shows, not in a panel wedged under the candidate moves.
  if (await page.locator(".board-record-source").count()) {
    throw new Error("The source record is still rendered beside the board instead of in the node body.");
  }
  const mergedBody = await page.locator(".node-body-input").first().inputValue();
  if (!mergedBody.includes("元の棋譜")) {
    throw new Error(`The merged branch body does not carry its source record: ${JSON.stringify(mergedBody)}`);
  }
}

async function selectedNodeTitle(page) {
  return page.locator(".universe-shell [data-node-id]").evaluateAll((elements) => {
    const selected = elements.find((element) => element.dataset.selected === "true");
    if (!selected) return "";
    return (("value" in selected ? selected.value : selected.textContent) ?? "").trim();
  });
}

/** The universe overlay repaints a frame behind the viewer, so wait it out. */
async function settledSelectedNodeTitle(page, previousTitle) {
  await page.waitForFunction((previous) => {
    const elements = Array.from(document.querySelectorAll(".universe-shell [data-node-id]"));
    const selected = elements.find((element) => element.dataset.selected === "true");
    const title = selected ? (("value" in selected ? selected.value : selected.textContent) ?? "").trim() : "";
    return Boolean(title) && title !== previous;
  }, previousTitle, { timeout: 10_000 });
  return selectedNodeTitle(page);
}

async function verifyBoardChildBodyPreview(page, mode) {
  await page.getByRole("button", { name: "一手進む" }).click();
  await page.locator(".node-body-input").fill("1234567890AB\nsecond line");
  await page.getByRole("button", { name: "一手戻る" }).click();
  const preview = page.locator(".board-node-body-preview").filter({ hasText: "1234567890…" }).first();
  await preview.waitFor({ state: "visible", timeout: 5_000 });
  const text = (await preview.textContent())?.trim();
  if (text !== "1234567890…") {
    throw new Error(`${mode} board child body preview was not limited to the first ten characters: ${text}`);
  }
}

async function playShogiMove(page, move) {
  const board = await page.locator(".shogi-board-host").boundingBox();
  if (!board) throw new Error("Shogi board did not get a bounding box.");
  const point = (column, row) => ({ x: board.x + board.width * ((column + 0.5) / 9), y: board.y + board.height * ((row + 0.5) / 9) });
  const from = point(move.fromColumn, move.fromRow);
  const to = point(move.toColumn, move.toRow);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

async function verifyShogiCandidateBranches() {
  const { context, page } = await createPage({ width: 980, height: 900 });
  try {
    const promotionBranches = `後手の持駒：なし
  ９ ８ ７ ６ ５ ４ ３ ２ １
+---------------------------+
| ・ ・ ・ ・v玉 ・ ・ ・ ・|一
| ・ ・ ・ ・ ・ ・ ・ ・ ・|二
| ・ ・ ・ ・ ・ ・ ・ ・ ・|三
| ・ 飛 ・ ・ ・ ・ ・ ・ ・|四
| ・ ・ ・ ・ ・ ・ ・ ・ ・|五
| ・ ・ ・ ・ ・ ・ ・ ・ ・|六
| ・ ・ ・ ・ ・ ・ ・ ・ ・|七
| ・ ・ ・ ・ ・ ・ ・ ・ ・|八
| ・ ・ ・ ・ 玉 ・ ・ ・ ・|九
+---------------------------+
先手の持駒：なし
先手番
手数----指手---------消費時間--
   1 ８二飛(84)   ( 0:00/00:00:00)+

変化：1手
   1 ８二飛成(84) ( 0:00/00:00:00)
`;
    await importRecord(page, "promotion-branches.kif", promotionBranches, ".shogi-viewer");
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => {
      const board = document.querySelector(".shogi-board-host")?.getBoundingClientRect();
      const targets = [...document.querySelectorAll(".shogi-candidate-arrow-hit[data-candidate-square='8b']")]
        .map((target) => {
          const rect = target.getBoundingClientRect();
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        });
      const lines = [...document.querySelectorAll(".shogi-candidate-arrows line")]
        .map((line) => ["x1", "y1", "x2", "y2"].map((name) => Number(line.getAttribute(name))));
      return board ? {
        board: { x: board.x, y: board.y, width: board.width, height: board.height },
        targets,
        lines,
      } : null;
    });
    if (!state || state.targets.length !== 2 || state.lines.length !== 2 || state.lines.some((line) => line.some((value) => !Number.isFinite(value)))) {
      throw new Error(`Shogi promotion candidates did not render two finite arrows: ${JSON.stringify(state)}`);
    }
    const destination = {
      x: state.board.x + state.board.width * 1.5 / 9,
      y: state.board.y + state.board.height * 1.5 / 9,
    };
    const [first, second] = state.targets;
    const targetXs = [first.x, second.x].sort((a, b) => a - b);
    if (!(targetXs[0] < destination.x && targetXs[1] > destination.x) || Math.abs(first.y - destination.y) > 2 || Math.abs(second.y - destination.y) > 2) {
      throw new Error(`Shogi promotion targets do not straddle 8b: ${JSON.stringify({ destination, targets: state.targets })}`);
    }
    const cellWidth = state.board.width / 9;
    if (state.targets.some((target) => Math.abs(target.x - destination.x) >= cellWidth / 2)) {
      throw new Error(`Shogi promotion target escaped its destination cell: ${JSON.stringify({ destination, targets: state.targets })}`);
    }

    // A deliberately selected variation must remain the next-step choice
    // after going back to the shared position and advancing again.
    await page.locator(".shogi-variations button").nth(1).click();
    const chosenNodeId = await page.locator('.universe-shell [data-selected="true"]').getAttribute("data-node-id");
    if (!chosenNodeId) throw new Error("Shogi selected variation did not focus a node.");
    await page.getByRole("button", { name: "一手戻る" }).click();
    await page.locator(".shogi-candidate-arrow-hit").first().waitFor({ state: "visible" });
    await page.getByRole("button", { name: "一手進む" }).click();
    const replayedNodeId = await page.locator('.universe-shell [data-selected="true"]').getAttribute("data-node-id");
    if (replayedNodeId !== chosenNodeId) {
      throw new Error(`Shogi next navigation forgot the selected variation: chosen=${chosenNodeId} replayed=${replayedNodeId}`);
    }

    // The last-position control must follow that same remembered branch when
    // it is invoked from the shared position.
    await page.locator(".shogi-viewer-icon").nth(2).click();
    await page.locator(".shogi-candidate-arrow-hit").first().waitFor({ state: "visible" });
    await page.locator(".shogi-viewer-icon").last().click();
    const tailedNodeId = await page.locator('.universe-shell [data-selected="true"]').getAttribute("data-node-id");
    if (tailedNodeId !== chosenNodeId) {
      throw new Error(`Shogi last navigation forgot the selected variation: chosen=${chosenNodeId} tailed=${tailedNodeId}`);
    }
  } finally {
    await context.close();
  }
}

async function verifyChess() {
  const { context, page } = await createPage({ width: 1440, height: 900 });
  try {
    await importFixture(page, "chess");
    const initialRecordNodeId = await page.evaluate(() => {
      const root = JSON.parse(window.localStorage.getItem("mind-atlas-notebook-v2") || "null");
      return root?.children?.[0]?.id || "";
    });
    await page.locator(".atlas-logo-crumb").click();
    if (initialRecordNodeId) {
      await page.locator(`.universe-shell [data-selected="true"][data-node-id="${initialRecordNodeId}"]`).waitFor({ state: "visible" });
    }
    await page.waitForTimeout(700);
    await verifyBoardExport(page, "chess");
    await assertBoardModeLayout(page, "chess", false);
    await assertDesktopBoardFocusCenter(page, "chess");
    await verifyBoardChildBodyPreview(page, "chess");
    await assertDesktopInputLayer(page);
    await captureScreenshot(page, "chess-desktop");
    const chessPalette = await page.locator(".chess-board-host cg-board").evaluate((board) => {
      const style = getComputedStyle(board);
      return { backgroundImage: style.backgroundImage, backgroundSize: style.backgroundSize };
    });
    if (!chessPalette.backgroundImage.includes("conic-gradient") || chessPalette.backgroundSize !== "25% 25%") {
      throw new Error(`Chess board should use a stable green-and-white checker pattern: ${JSON.stringify(chessPalette)}`);
    }
    if (await page.locator(".chess-candidate-arrows line").count() < 1) throw new Error("Chess root candidate arrow is missing.");
    // An already recorded move must also work through normal source/dest
    // input instead of requiring the visual candidate marker.
    await clickChessMove(page, "e2", "e4");
    await page.locator(".chess-viewer-position").filter({ hasText: "1 ply" }).waitFor();
    await page.getByRole("button", { name: "一手戻る" }).click();
    await page.locator(".chess-viewer-position").filter({ hasText: "開始局面" }).waitFor();
    const whiteFiles = await chessCoordinatePositions(page);
    await page.getByRole("button", { name: "盤面を反転" }).click();
    const blackFiles = await chessCoordinatePositions(page);
    if (!(whiteFiles.a < whiteFiles.h && blackFiles.a > blackFiles.h)) {
      throw new Error(`Chess orientation did not reverse its coordinates: ${JSON.stringify({ whiteFiles, blackFiles })}`);
    }
    await page.getByRole("button", { name: "盤面を反転" }).click();
    for (let ply = 1; ply <= 5; ply += 1) {
      await page.getByRole("button", { name: "一手進む" }).click();
      await page.locator(".chess-viewer-position").filter({ hasText: `${ply} ply` }).waitFor();
    }
    if (await page.locator(".chess-board-host square.last-move").count() !== 2) throw new Error("Chess last move highlight is missing.");
    const board = await page.locator(".chess-board-host").boundingBox();
    if (!board) throw new Error("Chess board did not get a bounding box.");
    const from = { x: board.x + board.width / 16, y: board.y + board.height * 3 / 16 };
    const to = { x: board.x + board.width / 16, y: board.y + board.height * 5 / 16 };
    await dragBetween(page, from, to);
    await page.locator(".chess-viewer-position").filter({ hasText: "6 ply" }).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "一手戻る" }).click();
    await page.locator(".chess-viewer-position").filter({ hasText: "5 ply" }).waitFor();
    if (await page.locator(".chess-candidate-arrows line").count() < 1) throw new Error("New chess branch arrow is missing.");
    await assertBoardMenuIsSimplified(page);
  } finally {
    await context.close();
  }
}

async function verifyChessSpecialMoves() {
  const castlingPage = await createPage({ width: 1440, height: 900 });
  try {
    const castling = '[Event "Castling"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 *';
    await importRecord(castlingPage.page, "castling.pgn", castling, ".chess-viewer");
    for (let ply = 1; ply <= 6; ply += 1) {
      await castlingPage.page.getByRole("button", { name: "一手進む" }).click();
      await castlingPage.page.locator(".chess-viewer-position").filter({ hasText: `${ply} ply` }).waitFor();
    }
    await castlingPage.page.waitForTimeout(220);
    await playChessMove(castlingPage.page, "e1", "g1");
    await castlingPage.page.locator(".chess-viewer-position").filter({ hasText: "7 ply" }).waitFor({ timeout: 5_000 });
    if (await castlingPage.page.locator(".chess-board-host square.last-move").count() !== 2) throw new Error("Chess castling did not retain its last-move highlight.");
  } finally {
    await castlingPage.context.close();
  }

  const promotionPage = await createPage({ width: 1440, height: 900 });
  try {
    const promotion = '[Event "Promotion"]\n[Result "*"]\n\n1. a4 h5 2. a5 h4 3. a6 h3 4. axb7 hxg2 *';
    await importRecord(promotionPage.page, "promotion.pgn", promotion, ".chess-viewer");
    for (let ply = 1; ply <= 8; ply += 1) {
      await promotionPage.page.getByRole("button", { name: "一手進む" }).click();
      await promotionPage.page.locator(".chess-viewer-position").filter({ hasText: `${ply} ply` }).waitFor();
    }
    await promotionPage.page.waitForTimeout(220);
    await playChessMove(promotionPage.page, "c2", "c3");
    await promotionPage.page.locator(".chess-viewer-position").filter({ hasText: "9 ply" }).waitFor({ timeout: 5_000 });
    await promotionPage.page.getByRole("button", { name: "一手戻る" }).click();
    await promotionPage.page.locator(".chess-viewer-position").filter({ hasText: "8 ply" }).waitFor();
    await promotionPage.page.waitForTimeout(220);
    await clickChessMove(promotionPage.page, "b7", "a8");
    const picker = promotionPage.page.locator(".chess-promotion-picker");
    await promotionPage.page.waitForTimeout(300);
    if (!await picker.isVisible()) {
      const promotionState = await inspectChessSquares(promotionPage.page, ["b7", "a8"]);
      throw new Error(`Chess promotion picker did not open: ${JSON.stringify(promotionState)}`);
    }
    await picker.getByRole("button", { name: "Q", exact: true }).click();
    await promotionPage.page.locator(".chess-viewer-position").filter({ hasText: "9 ply" }).waitFor({ timeout: 5_000 });
  } finally {
    await promotionPage.context.close();
  }
}

async function playChessMove(page, fromSquare, toSquare) {
  const board = await page.locator(".chess-board-host").boundingBox();
  if (!board) throw new Error("Chess board did not get a bounding box.");
  const squarePoint = (square) => {
    const file = square.charCodeAt(0) - 97;
    const rank = Number(square[1]);
    return {
      x: board.x + board.width * ((file + 0.5) / 8),
      y: board.y + board.height * ((8 - rank + 0.5) / 8),
    };
  };
  await dragBetween(page, squarePoint(fromSquare), squarePoint(toSquare));
}

async function clickChessMove(page, fromSquare, toSquare) {
  const board = await page.locator(".chess-board-host").boundingBox();
  if (!board) throw new Error("Chess board did not get a bounding box.");
  const squarePoint = (square) => {
    const file = square.charCodeAt(0) - 97;
    const rank = Number(square[1]);
    return {
      x: board.x + board.width * ((file + 0.5) / 8),
      y: board.y + board.height * ((8 - rank + 0.5) / 8),
    };
  };
  const from = squarePoint(fromSquare);
  const to = squarePoint(toSquare);
  await page.mouse.click(from.x, from.y);
  await page.waitForTimeout(80);
  const selected = await page.locator(".chess-board-host square.selected").count();
  const destinations = await page.locator(".chess-board-host square.move-dest").count();
  if (selected !== 1 || destinations < 1) {
    throw new Error(`Chess tap selection failed for ${fromSquare}: selected=${selected}, destinations=${destinations}`);
  }
  const destinationStyle = await page.locator(".chess-board-host square.move-dest").first().evaluate((element) => {
    const style = getComputedStyle(element, "::after");
    return { content: style.content, width: style.width, backgroundColor: style.backgroundColor, borderTopWidth: style.borderTopWidth };
  });
  if (destinationStyle.content === "none" || destinationStyle.width === "0px"
    || (destinationStyle.backgroundColor === "rgba(0, 0, 0, 0)" && destinationStyle.borderTopWidth === "0px")) {
    throw new Error(`Chess legal destination marker is not visible: ${JSON.stringify(destinationStyle)}`);
  }
  await page.mouse.click(to.x, to.y);
}

async function inspectChessSquares(page, squares) {
  return page.evaluate((requested) => {
    const board = document.querySelector(".chess-board-host")?.getBoundingClientRect();
    if (!board) return null;
    const at = (square) => {
      const file = square.charCodeAt(0) - 97;
      const rank = Number(square[1]);
      const x = board.x + board.width * ((file + 0.5) / 8);
      const y = board.y + board.height * ((8 - rank + 0.5) / 8);
      const hit = document.elementFromPoint(x, y);
      return { square, hit: hit?.tagName, className: hit?.getAttribute("class") ?? "" };
    };
    return {
      squares: requested.map(at),
      selected: document.querySelectorAll(".chess-board-host square.selected").length,
      destinations: document.querySelectorAll(".chess-board-host square.move-dest").length,
      position: document.querySelector(".chess-viewer-position")?.textContent,
      turn: document.querySelector(".board-turn-indicator")?.textContent,
      wraps: document.querySelectorAll(".chess-board-host .cg-wrap").length,
      boards: document.querySelectorAll(".chess-board-host cg-board").length,
      board: { x: board.x, y: board.y, width: board.width, height: board.height },
      pawns: [...document.querySelectorAll(".chess-board-host piece.white.pawn")].map((piece) => {
        const rect = piece.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, className: piece.getAttribute("class"), transform: piece.style.transform };
      }),
    };
  }, squares);
}

async function verifyGo() {
  const { context, page } = await createPage({ width: 1440, height: 900 });
  try {
    await importFixture(page, "go");
    await verifyBoardExport(page, "go");
    await assertBoardModeLayout(page, "go", false);
    await assertDesktopBoardFocusCenter(page, "go");
    await verifyBoardChildBodyPreview(page, "go");
    await assertDesktopInputLayer(page);
    await captureScreenshot(page, "go-desktop");
    const goEdgeGeometry = await page.locator(".go-point.is-left-edge.is-top-edge").first().evaluate((point) => {
      const rect = point.getBoundingClientRect();
      const horizontal = getComputedStyle(point, "::before");
      const vertical = getComputedStyle(point, "::after");
      return {
        pointWidth: rect.width,
        pointHeight: rect.height,
        horizontalLeft: Number.parseFloat(horizontal.left),
        horizontalWidth: Number.parseFloat(horizontal.width),
        verticalTop: Number.parseFloat(vertical.top),
        verticalHeight: Number.parseFloat(vertical.height),
      };
    });
    if (
      goEdgeGeometry.horizontalLeft < goEdgeGeometry.pointWidth * 0.4
      || goEdgeGeometry.horizontalWidth > goEdgeGeometry.pointWidth * 0.6
      || goEdgeGeometry.verticalTop < goEdgeGeometry.pointHeight * 0.4
      || goEdgeGeometry.verticalHeight > goEdgeGeometry.pointHeight * 0.6
    ) {
      throw new Error(`Go grid lines should terminate at the outer intersections: ${JSON.stringify(goEdgeGeometry)}`);
    }
    await page.getByRole("button", { name: "一手進む" }).click();
    await page.locator(".go-viewer-position").filter({ hasText: "1 手目" }).waitFor();
    if (await page.locator(".go-point.is-last").count() !== 1) throw new Error("Go last move marker is missing.");
    if (await page.locator(".go-point.is-candidate").count() !== 2) throw new Error("Go branch candidates are not marked on the board.");
    const lastBeforeFlip = await page.locator(".go-point.is-last").boundingBox();
    await page.getByRole("button", { name: "盤面を反転" }).click();
    const lastAfterFlip = await page.locator(".go-point.is-last").boundingBox();
    if (!lastBeforeFlip || !lastAfterFlip || (Math.abs(lastBeforeFlip.x - lastAfterFlip.x) < 4 && Math.abs(lastBeforeFlip.y - lastAfterFlip.y) < 4)) {
      throw new Error("Go orientation did not rotate the board position.");
    }
    await page.getByRole("button", { name: "盤面を反転" }).click();
    const firstCandidate = page.locator(".go-variations button").first();
    await firstCandidate.click();
    await page.locator(".go-viewer-position").filter({ hasText: "2 手目" }).waitFor();
    await page.locator(".go-point").first().click();
    await page.locator(".go-viewer-position").filter({ hasText: "3 手目" }).waitFor();
    await assertBoardMenuIsSimplified(page);
  } finally {
    await context.close();
  }
}

async function verifyGoKo() {
  const { context, page } = await createPage({ width: 1440, height: 900 });
  try {
    const ko = "(;GM[1]FF[4]SZ[5]AB[ab][ba][bc][cb]AW[ca][cc][db];W[bb])";
    await importRecord(page, "ko.sgf", ko, ".go-viewer");
    await page.getByRole("button", { name: "一手進む" }).click();
    await page.locator(".go-viewer-position").filter({ hasText: "1 手目" }).waitFor();
    await page.locator(".go-point").nth(7).click();
    await page.locator(".board-game-viewer-status").filter({ hasText: "コウ" }).waitFor();
    if (!await page.locator(".go-viewer-position").filter({ hasText: "1 手目" }).isVisible()) {
      throw new Error("Go immediate ko recapture incorrectly created a move node.");
    }
  } finally {
    await context.close();
  }
}

async function verifySpatialBackgroundNavigation() {
  for (const mode of ["shogi", "chess", "go"]) {
    const { context, page } = await createPage({ width: 1440, height: 900 });
    try {
      await importFixture(page, mode);
      await page.waitForTimeout(500);
      const initialNodeId = await selectedNodeId(page);
      if (!initialNodeId) throw new Error(`${mode} spatial navigation has no initial active node.`);

      await clickCanvasHalf(page, "right", `${mode} child navigation`);
      const childNodeId = await selectedNodeId(page);
      if (!childNodeId || childNodeId === initialNodeId) {
        throw new Error(`${mode} right-half background click did not perform one forward navigation: initial=${initialNodeId}, child=${childNodeId}`);
      }

      await clickCanvasHalf(page, "left", `${mode} parent navigation`);
      const parentNodeId = await selectedNodeId(page);
      if (parentNodeId !== initialNodeId) {
        throw new Error(`${mode} left-half background click did not return to the previous position: expected=${initialNodeId}, actual=${parentNodeId}`);
      }
    } finally {
      await context.close();
    }
  }

  const { context, page } = await createPage({ width: 1440, height: 900 });
  try {
    await importFixture(page, "go");
    await page.waitForTimeout(500);
    await clickCanvasHalf(page, "right", "Go branch setup");
    const firstMoveId = await selectedNodeId(page);
    const variations = page.locator(".go-variations button");
    if (await variations.count() !== 2) throw new Error("Go spatial navigation fixture did not expose two branch choices.");
    await variations.nth(1).click();
    await page.waitForTimeout(1400);
    const preferredChildId = await selectedNodeId(page);
    if (!preferredChildId || preferredChildId === firstMoveId) {
      throw new Error(`Go branch choice did not focus the second variation: first=${firstMoveId}, preferred=${preferredChildId}`);
    }
    await clickCanvasHalf(page, "left", "Go branch return");
    if (await selectedNodeId(page) !== firstMoveId) throw new Error("Go left-half background click did not return to the branch position.");
    await clickCanvasHalf(page, "right", "Go preferred branch");
    if (await selectedNodeId(page) !== preferredChildId) {
      throw new Error(`Go right-half background click ignored the preferred variation: expected=${preferredChildId}, actual=${await selectedNodeId(page)}`);
    }
  } finally {
    await context.close();
  }
}

async function selectedNodeId(page) {
  return page.locator('.universe-shell [data-selected="true"]').first().getAttribute("data-node-id");
}

async function clickCanvasHalf(page, side, label) {
  const box = await page.locator("canvas").boundingBox();
  if (!box) throw new Error(`Missing canvas while testing ${label}.`);
  await page.evaluate(() => {
    window.__mindAtlasVerifySpatialInteractions = 0;
    window.__mindAtlasVerifySpatialClicks = 0;
    window.addEventListener("mindatlas:universe-background-interaction", () => {
      window.__mindAtlasVerifySpatialInteractions += 1;
    });
    window.addEventListener("mindatlas:universe-background-click", () => {
      window.__mindAtlasVerifySpatialClicks += 1;
    });
  });
  const ratios = side === "right"
    ? [[0.78, 0.24], [0.82, 0.5], [0.72, 0.68]]
    : [[0.22, 0.24], [0.18, 0.5], [0.28, 0.68]];
  let interactionFired = false;
  for (const [xRatio, yRatio] of ratios) {
    const before = await page.evaluate(() => window.__mindAtlasVerifySpatialInteractions ?? 0);
    await page.mouse.click(box.x + box.width * xRatio, box.y + box.height * yRatio);
    await page.waitForTimeout(80);
    const after = await page.evaluate(() => window.__mindAtlasVerifySpatialInteractions ?? 0);
    if (after > before) {
      interactionFired = true;
      break;
    }
  }
  if (!interactionFired) throw new Error(`No background interaction fired while testing ${label}.`);
  const clickCount = await page.evaluate(() => window.__mindAtlasVerifySpatialClicks ?? 0);
  if (clickCount <= 0) throw new Error(`No background click fired while testing ${label}.`);
  await page.waitForTimeout(1400);
}


/**
 * The branch controls replay the moves in between rather than warping, so the
 * intermediate positions have to be seen. The circle is the fork mark and must
 * stay smaller than the chevron, which is what keeps the pair compact.
 */
async function verifyBranchReplayControls() {
  const branchedKif = [
    "#KIF version=2.0",
    "手合割：平手",
    "手数----指手---------",
    "   1 ７六歩(77)",
    "   2 ３四歩(33)",
    "   3 ２六歩(27)",
    "   4 ８四歩(83)",
    "   5 ２五歩(26)",
    "",
    "変化：4手",
    "   4 ４四歩(43)",
    "",
  ].join("\n");

  for (const [mode, fixture, viewer, iconClass] of [
    ["shogi", { name: "branch-replay.kif", content: branchedKif }, ".shogi-viewer", "shogi-viewer-icon"],
    ["chess", fixtures.chess, ".chess-viewer", "chess-viewer-icon"],
    ["go", fixtures.go, ".go-viewer", "go-viewer-icon"],
  ]) {
    const { context, page } = await createPage({ width: 980, height: 900 });
    try {
      await importRecord(page, fixture.name, fixture.content, viewer);
      await page.waitForTimeout(400);
      const marks = await page.evaluate((iconClassName) => {
        const buttons = [...document.querySelectorAll(`.${iconClassName}.board-branch-jump`)];
        return buttons.map((button) => {
          const svg = button.querySelector("svg");
          const dot = button.querySelector("circle");
          const chevron = button.querySelector("path");
          const rect = button.getBoundingClientRect();
          const sibling = document.querySelector(`.${iconClassName}:not(.board-branch-jump) svg`);
          return {
            label: button.getAttribute("aria-label") ?? "",
            text: (button.textContent ?? "").trim(),
            viewBox: svg?.getAttribute("viewBox") ?? "",
            strokeWidth: svg?.getAttribute("stroke-width") ?? "",
            iconWidth: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
            siblingIconWidth: sibling ? Math.round(sibling.getBoundingClientRect().width) : 0,
            dotWidth: dot ? dot.getBoundingClientRect().width : 0,
            chevronHeight: chevron ? chevron.getBoundingClientRect().height : 0,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        });
      }, iconClass);
      if (marks.length !== 2) throw new Error(`${mode} does not expose both branch replay controls: ${JSON.stringify(marks)}`);
      for (const mark of marks) {
        // Drawn, not typed: a text glyph takes its weight and size from the
        // font and never lines up with the lucide icons beside it.
        if (mark.text !== "") throw new Error(`${mode} branch control still renders text: ${JSON.stringify(mark)}`);
        if (mark.viewBox !== "0 0 24 24" || mark.strokeWidth !== "2") {
          throw new Error(`${mode} branch icon does not share the icon grid: ${JSON.stringify(mark)}`);
        }
        if (mark.iconWidth !== mark.siblingIconWidth) {
          throw new Error(`${mode} branch icon is not the size of its neighbours: ${JSON.stringify(mark)}`);
        }
        // The fork marker is a dot, not a ring the size of the chevron.
        if (!(mark.dotWidth > 0 && mark.dotWidth < mark.chevronHeight * 0.6)) {
          throw new Error(`${mode} branch dot is not small enough: ${JSON.stringify(mark)}`);
        }
        if (mark.width > 44 || mark.height > 44) {
          throw new Error(`${mode} branch control is not compact: ${JSON.stringify(mark)}`);
        }
      }

      // Adding controls to this row once pushed the last one off screen, so the
      // row is measured rather than trusted.
      const overflow = await page.evaluate((viewerSelector) => {
        const toolbar = document.querySelector(`${viewerSelector} [class$="-viewer-toolbar"]`);
        if (!toolbar) return { missing: true };
        const bounds = toolbar.getBoundingClientRect();
        const escaped = [...toolbar.querySelectorAll("button")]
          .map((button) => ({ label: button.getAttribute("aria-label") ?? "", rect: button.getBoundingClientRect() }))
          .filter(({ rect }) => rect.right > bounds.right + 0.5 || rect.left < bounds.left - 0.5)
          .map(({ label, rect }) => ({ label, left: Math.round(rect.left), right: Math.round(rect.right) }));
        return { missing: false, toolbarRight: Math.round(bounds.right), escaped };
      }, viewer);
      if (overflow.missing) throw new Error(`${mode} viewer has no toolbar to measure`);
      if (overflow.escaped.length) {
        throw new Error(`${mode} toolbar controls overflow the panel: ${JSON.stringify(overflow)}`);
      }
      console.log(`verify:board-ui:branch-replay:${mode}:controls:passed`);
    } finally {
      await context.close();
    }
  }

  // The shogi fixture forks at move 4, so the forward control has somewhere to
  // go and the moves before the fork must be shown on the way.
  const { context, page } = await createPage({ width: 980, height: 900 });
  try {
    await importRecord(page, "branch-replay.kif", branchedKif, ".shogi-viewer");
    await page.waitForTimeout(400);
    const toFirst = page.getByRole("button", { name: "初期局面に戻る" });
    if (!await toFirst.isDisabled()) {
      await toFirst.click();
      await page.waitForTimeout(250);
    }
    const nextBranch = page.getByRole("button", { name: "次の分岐局面まで早送り" });
    if (await nextBranch.isDisabled()) throw new Error("The forward branch control is disabled although the record forks.");

    const seen = await page.evaluate(async () => {
      const readPly = () => document.querySelector(".shogi-viewer-position")?.textContent ?? "";
      const observed = [readPly()];
      const timer = setInterval(() => {
        const ply = readPly();
        if (ply !== observed[observed.length - 1]) observed.push(ply);
      }, 20);
      const button = [...document.querySelectorAll(".shogi-viewer-icon.board-branch-jump")]
        .find((element) => (element.getAttribute("aria-label") ?? "").includes("早送り"));
      button?.click();
      await new Promise((resolve) => setTimeout(resolve, 1400));
      clearInterval(timer);
      return observed;
    });
    if (seen.length < 3) {
      throw new Error(`The branch replay warped instead of playing the moves in between: ${JSON.stringify(seen)}`);
    }
    const variationCount = await page.locator(".shogi-variations button").count();
    if (variationCount < 2) {
      throw new Error(`The branch replay did not stop on a forking position: ${variationCount} variations`);
    }
    // Standing on the fork itself there is nothing earlier to go back to; the
    // control only becomes available once the user is inside one of the lines.
    const previousBranch = page.getByRole("button", { name: "手前の分岐局面まで早戻し" });
    if (!await previousBranch.isDisabled()) {
      throw new Error("The backward branch control should be disabled while standing on the first fork.");
    }
    await page.locator(".shogi-variations button").first().click();
    await page.waitForTimeout(300);
    if (await previousBranch.isDisabled()) throw new Error("The backward branch control is disabled inside a variation.");
    await previousBranch.click();
    await page.waitForTimeout(900);
    const backVariationCount = await page.locator(".shogi-variations button").count();
    if (backVariationCount < 2) {
      throw new Error(`The backward replay did not return to the fork: ${backVariationCount} variations`);
    }
    console.log(`verify:board-ui:branch-replay:shogi:replay:passed steps=${seen.length}`);
  } finally {
    await context.close();
  }
}

async function verifyMobileLayout(mode) {
  const { context, page } = await createPage({ ...mobileViewport, mobile: true });
  try {
    await importFixture(page, mode);
    const { board, universe } = await assertBoardModeLayout(page, mode, true);
    await page.waitForTimeout(1_450);
    await assertMobileBoardFocusScale(page, mode);
    await assertMobileAtlasComposition(page, `${mode} initial load`, universe, { strictCenter: true });
    await focusMobileBoardMidRecord(page, mode);
    await page.waitForTimeout(1_450);
    const panel = activeFocusPanel(page);
    const globalMenu = await page.locator(".global-menu").boundingBox();
    if (!globalMenu) throw new Error(`${mode} mobile global menu is missing.`);
    const viewport = { x: 0, y: 0, width: page.viewportSize().width, height: page.viewportSize().height };
    await assertRectInside(viewport, globalMenu, `${mode} mobile global menu`);
    if (await panel.locator(".panel-toolbar").isVisible()) throw new Error(`${mode} mobile editor toolbar should be hidden.`);
    if (await panel.locator(".panel-text-section").isVisible()) throw new Error(`${mode} mobile text editor panel should be hidden.`);
    if (await page.locator(".atlas-breadcrumb").isVisible()) throw new Error(`${mode} mobile breadcrumb should be hidden.`);
    if (await page.locator(".operation-panel-desktop").isVisible()) throw new Error(`${mode} mobile operation panel should be hidden.`);
    if (await panel.locator(".editor-panel-role").isVisible()) throw new Error(`${mode} mobile Editor label should be hidden.`);
    if (await panel.locator(".return-button").isVisible()) throw new Error(`${mode} mobile return button should be hidden.`);
    const addSibling = page.getByRole("button", { name: "Add sibling" });
    if (await addSibling.isVisible()) throw new Error(`${mode} mobile Enter operation should be hidden.`);
    if (board.x < 8 || board.x + board.width > page.viewportSize().width - 8) throw new Error(`${mode} mobile board overflows horizontally.`);
    await assertMobileCandidateVisibility(page, mode);
    await captureScreenshot(page, `${mode}-mobile`);
    await assertMobileAtlasComposition(page, `${mode} auto focus`, universe);
    await assertVariationStripHorizontalScroll(page, mode);
    const titleInputs = page.locator('.universe-shell input[aria-label$="のタイトル"]');
    if (await titleInputs.count()) {
      const activeTitle = await titleInputs.last().boundingBox();
      if (activeTitle && !rectsOverlap(activeTitle, universe)) throw new Error(`${mode} active node title is outside the compact universe.`);
    }
    const compactFields = await page.locator(".board-mobile-node-title, .board-mobile-node-body").evaluateAll((fields) => fields.map((field) => {
      const rect = field.getBoundingClientRect();
      const style = getComputedStyle(field);
      return { width: rect.width, border: style.borderTopWidth, outline: style.outlineWidth, background: style.backgroundColor };
    }));
    if (!compactFields.length || compactFields.some((field) => field.width > 134 || field.border !== "0px")) {
      throw new Error(`${mode} mobile node text fields are not compact and borderless: ${JSON.stringify(compactFields)}`);
    }
    await assertMobileImeComposition(page, mode);
    if (mode === "shogi") {
      const coordinateState = await page.evaluate(() => {
        const board = document.querySelector(".shogi-board-host")?.getBoundingClientRect();
        const file = document.querySelector(".shogi-file-coordinates span")?.getBoundingClientRect();
        const rank = document.querySelector(".shogi-rank-coordinates span")?.getBoundingClientRect();
        return board && file && rank ? {
          board: rectJson(board), file: rectJson(file), rank: rectJson(rank),
        } : null;
        function rectJson(rect) { return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; }
      });
      if (!coordinateState
        || coordinateState.file.y + coordinateState.file.height > coordinateState.board.y + 1
        || coordinateState.rank.x < coordinateState.board.x + coordinateState.board.width - 1) {
        throw new Error(`Shogi mobile coordinates still overlap board pieces: ${JSON.stringify(coordinateState)}`);
      }
    }
  } finally {
    await context.close();
  }
}

/**
 * Board-mode mobile fields live inside a drei `<Html>` portal. When they were
 * bound straight to the store, React restored the previous value into the
 * focused element on every composition update: IME composition was cancelled
 * and Japanese could only be typed as unconverted hiragana. The element must
 * not be written to, and must not be resized, while a composition is open.
 */
async function assertMobileImeComposition(page, mode) {
  for (const [selector, kind] of [["textarea.board-mobile-node-body", "body"], ["input.board-mobile-node-title", "title"]]) {
    const probe = await page.evaluate(async ({ selector }) => {
      const element = document.querySelector(selector);
      if (!element) return { missing: true };
      const prototype = element.tagName === "INPUT" ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
      const writes = [];
      const widths = [];
      let composing = false;
      Object.defineProperty(element, "value", {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(next) { if (composing) writes.push(next); descriptor.set.call(this, next); },
      });
      element.focus();
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      composing = true;
      for (const text of ["に", "にほ", "にほん", "にほんごにゅうりょく"]) {
        descriptor.set.call(element, text);
        element.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: text }));
        element.dispatchEvent(new InputEvent("input", { bubbles: true, data: text.slice(-1), inputType: "insertCompositionText", isComposing: true }));
        await new Promise((resolve) => setTimeout(resolve, 90));
        widths.push(Math.round(element.getBoundingClientRect().width));
      }
      composing = false;
      // The IME converts, then commits.
      descriptor.set.call(element, "日本語入力");
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語入力" }));
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing: false }));
      await new Promise((resolve) => setTimeout(resolve, 260));
      const committed = descriptor.get.call(element);
      delete element.value;
      return { writes, widths, committed, focused: document.activeElement === element };
    }, { selector });

    if (probe.missing) throw new Error(`${mode} mobile ${kind} field is missing; the IME check cannot run.`);
    if (probe.writes.length) {
      throw new Error(`${mode} mobile ${kind} field was rewritten during IME composition, which cancels conversion: ${JSON.stringify(probe.writes)}`);
    }
    if (new Set(probe.widths).size !== 1) {
      throw new Error(`${mode} mobile ${kind} field was resized during IME composition, which cancels conversion: ${JSON.stringify(probe.widths)}`);
    }
    if (probe.committed !== "日本語入力") {
      throw new Error(`${mode} mobile ${kind} field did not keep the converted text: ${JSON.stringify(probe.committed)}`);
    }
  }

  // The node summary is the first line of the body, so it must be split on a
  // real newline rather than a literal backslash-n.
  const summary = await page.evaluate(async () => {
    const element = document.querySelector("textarea.board-mobile-node-body");
    if (!element) return { missing: true };
    const descriptor = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
    const nodeId = element.dataset.nodeId;
    const twoLines = ["一行目", "二行目"].join(String.fromCharCode(10));
    descriptor.set.call(element, twoLines);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", isComposing: false }));
    const findNode = (node) => {
      if (!node) return null;
      if (node.id === nodeId) return node;
      for (const child of node.children ?? []) {
        const found = findNode(child);
        if (found) return found;
      }
      return null;
    };
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stored = window.localStorage.getItem("mind-atlas-notebook-v2");
      if (!stored) continue;
      const node = findNode(JSON.parse(stored));
      if (node?.body === twoLines) return { summary: node.summary, body: node.body };
    }
    return { timedOut: true };
  });
  if (summary.missing) throw new Error(`${mode} mobile body field is missing; the summary check cannot run.`);
  if (summary.timedOut) throw new Error(`${mode} mobile body edit never reached the stored notebook.`);
  if (summary.summary !== "一行目") {
    throw new Error(`${mode} mobile body summary is not the first line of the body: ${JSON.stringify(summary)}`);
  }
}

async function focusMobileBoardMidRecord(page, mode) {
  const steps = mode === "go" ? 1 : 2;
  for (let step = 0; step < steps; step += 1) {
    await page.getByRole("button", { name: "一手進む" }).click();
  }
}

async function assertMobileBoardFocusScale(page, mode) {
  const metrics = await page.locator(".universe-shell").evaluate((element) => ({
    ratio: Number(element.getAttribute("data-board-mobile-focus-target-ratio")),
    referenceHeight: Number(element.getAttribute("data-board-mobile-reference-view-height")),
    referenceDiameter: Number(element.getAttribute("data-board-mobile-reference-node-diameter")),
    drawableHeight: Number(element.getAttribute("data-board-mobile-drawable-height")),
    targetDiameter: Number(element.getAttribute("data-board-mobile-target-node-diameter")),
    actualDiameter: Number(element.getAttribute("data-board-mobile-actual-node-diameter")),
    renderBudget: Number(element.getAttribute("data-board-render-budget")),
    renderedNodeCount: Number(element.getAttribute("data-board-rendered-node-count")),
    actualHeight: element.getBoundingClientRect().height,
  }));
  const expectedRatio = 57 / 359;
  const expectedDiameter = metrics.drawableHeight * expectedRatio;
  if (
    Math.abs(metrics.ratio - expectedRatio) > 0.000001
    || metrics.referenceHeight !== 359
    || metrics.referenceDiameter !== 57
    || Math.abs(metrics.drawableHeight - metrics.actualHeight) > 2
    || Math.abs(metrics.targetDiameter - expectedDiameter) > 0.05
    || Math.abs(metrics.actualDiameter - expectedDiameter) > 1
    || metrics.renderBudget !== 240
    || metrics.renderedNodeCount > metrics.renderBudget
  ) {
    throw new Error(`${mode} mobile board focus does not reproduce the measured 57/359 ratio: ${JSON.stringify(metrics)}`);
  }
}

async function assertMobileAtlasComposition(page, mode, universe, { strictCenter = false } = {}) {
  const composition = await page.evaluate(() => {
    const universeElement = document.querySelector(".universe-shell");
    const universeRect = universeElement?.getBoundingClientRect();
    if (!universeRect) return null;
    const visibleTitles = [...document.querySelectorAll(".universe-shell .board-mobile-node-title")]
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          selected: element.classList.contains("board-mobile-node-input"),
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          width: rect.width,
          height: rect.height,
          visible:
            rect.width > 0
            && rect.height > 0
            && rect.x < universeRect.right
            && rect.right > universeRect.left
            && rect.y < universeRect.bottom
            && rect.bottom > universeRect.top,
        };
      })
      .filter((entry) => entry.visible);
    const selected = visibleTitles.find((entry) => entry.selected) ?? null;
    const selectedBodyElement = document.querySelector(".universe-shell .board-mobile-node-body.board-mobile-node-input");
    const selectedBodyRect = selectedBodyElement?.getBoundingClientRect();
    const selectedBody = selectedBodyRect
      ? {
          x: selectedBodyRect.x + selectedBodyRect.width / 2,
          y: selectedBodyRect.y + selectedBodyRect.height / 2,
          visible:
            selectedBodyRect.width > 0
            && selectedBodyRect.height > 0
            && selectedBodyRect.x < universeRect.right
            && selectedBodyRect.right > universeRect.left
            && selectedBodyRect.y < universeRect.bottom
            && selectedBodyRect.bottom > universeRect.top,
        }
      : null;
    const xs = visibleTitles.map((entry) => entry.x);
    const ys = visibleTitles.map((entry) => entry.y);
    return {
      count: visibleTitles.length,
      spanX: xs.length ? Math.max(...xs) - Math.min(...xs) : 0,
      spanY: ys.length ? Math.max(...ys) - Math.min(...ys) : 0,
      selected,
      selectedBody,
      centerX: universeRect.x + universeRect.width / 2,
      centerY: universeRect.y + universeRect.height / 2,
    };
  });
  if (!composition?.selected || !composition.selectedBody?.visible) {
    throw new Error(`${mode} mobile Atlas has no selected node text anchors to evaluate.`);
  }
  const activeTextGap = Math.abs(composition.selectedBody.y - composition.selected.y);
  const minActiveTextGap = Math.min(universe.width, universe.height) * 0.12;
  const maxActiveTextGap = Math.min(universe.width, universe.height) * 0.44;
  const activeAnchorX = (composition.selected.x + composition.selectedBody.x) / 2;
  const activeAnchorY = (composition.selected.y + composition.selectedBody.y) / 2;
  const maxCenterOffsetX = universe.width * (strictCenter ? 0.08 : 0.24);
  const maxCenterOffsetY = universe.height * (strictCenter ? 0.12 : 0.3);
  if (
    composition.count < 2
    || activeTextGap < minActiveTextGap
    || activeTextGap > maxActiveTextGap
    || Math.abs(activeAnchorX - composition.centerX) > maxCenterOffsetX
    || Math.abs(activeAnchorY - composition.centerY) > maxCenterOffsetY
  ) {
    throw new Error(`${mode} mobile Atlas camera composition is too distant or off-center: ${JSON.stringify({ ...composition, activeTextGap, minActiveTextGap, maxActiveTextGap })}`);
  }
}

async function assertVariationStripHorizontalScroll(page, mode) {
  const state = await page.locator(`.${mode}-variations`).evaluate((strip) => {
    const source = strip.querySelector("button");
    if (!source) return null;
    const clones = [];
    for (let index = 0; index < 12; index += 1) {
      const clone = source.cloneNode(true);
      clone.textContent = `候補手 ${index + 1} ７六歩成`;
      clone.setAttribute("data-board-overflow-fixture", "true");
      strip.append(clone);
      clones.push(clone);
    }
    void strip.getBoundingClientRect();
    const firstStyle = getComputedStyle(clones[0]);
    const before = strip.scrollLeft;
    strip.scrollLeft = strip.scrollWidth;
    const result = {
      clientWidth: strip.clientWidth,
      scrollWidth: strip.scrollWidth,
      clientHeight: strip.clientHeight,
      scrollHeight: strip.scrollHeight,
      before,
      after: strip.scrollLeft,
      flexShrink: firstStyle.flexShrink,
      whiteSpace: firstStyle.whiteSpace,
      writingMode: firstStyle.writingMode,
      maxButtonHeight: Math.max(...clones.map((clone) => clone.getBoundingClientRect().height)),
    };
    clones.forEach((clone) => clone.remove());
    strip.scrollLeft = before;
    return result;
  });
  if (
    !state
    || state.scrollWidth <= state.clientWidth + 8
    || state.after <= 0
    || state.scrollHeight > state.clientHeight + 2
    || state.maxButtonHeight > state.clientHeight + 2
    || state.flexShrink !== "0"
    || state.whiteSpace !== "nowrap"
    || !state.writingMode.startsWith("horizontal")
  ) {
    throw new Error(`${mode} candidate strip is not a single horizontally scrollable row: ${JSON.stringify(state)}`);
  }
}

function parseViewport(value) {
  if (!value) return null;
  const match = /^(\d+)x(\d+)$/.exec(value.trim());
  if (!match) throw new Error(`Invalid MIND_ATLAS_BOARD_VIEWPORT: ${value}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

async function assertBoardControlsVisible(page, mode, previewRect) {
  const panel = activeFocusPanel(page);
  const toolbar = await panel.locator(`.${mode}-viewer-toolbar`).boundingBox();
  const footprintSelector = mode === "shogi" ? ".shogi-board-shell" : mode === "chess" ? ".chess-board-frame" : ".go-board-host";
  const footprint = await panel.locator(footprintSelector).boundingBox();
  const variations = await panel.locator(`.${mode}-variations`).boundingBox();
  const firstVariation = panel.locator(`.${mode}-variations button`).first();
  if (!toolbar || !footprint || !variations || !await firstVariation.isVisible()) {
    throw new Error(`${mode} board toolbar or candidate strip is not visible.`);
  }
  await assertRectInside(previewRect, toolbar, `${mode} board toolbar`);
  await assertRectInside(previewRect, footprint, `${mode} board`);
  await assertRectInside(previewRect, variations, `${mode} candidate strip`);
  const candidateGap = variations.y - (footprint.y + footprint.height);
  if (candidateGap < -2 || candidateGap > 14) throw new Error(`${mode} candidate strip is not directly below the board: gap=${candidateGap}`);
}

async function assertMobileCandidateVisibility(page, mode) {
  const marker = mode === "shogi"
    ? page.locator(".shogi-candidate-arrow-hit").first()
    : mode === "chess"
      ? page.locator(".chess-candidate-arrows line").first()
      : page.locator(".go-point.is-candidate").first();
  const visibility = mode === "chess"
    ? await marker.evaluate((line) => {
        const style = getComputedStyle(line);
        return {
          geometry: line instanceof SVGGeometryElement,
          length: line instanceof SVGGeometryElement ? line.getTotalLength() : 0,
          stroke: line.getAttribute("stroke") || style.stroke,
          opacity: Number(line.getAttribute("opacity") || style.opacity || 1),
        };
      })
    : { geometry: await marker.isVisible(), length: 1, stroke: "visible", opacity: 1 };
  if (!visibility.geometry || visibility.length <= 0.5 || visibility.stroke === "none" || visibility.opacity <= 0) {
    throw new Error(`${mode} mobile board candidate marker is not visible: ${JSON.stringify(visibility)}`);
  }
}

async function assertRectInside(container, item, label) {
  if (!item) throw new Error(`${label} is missing.`);
  const tolerance = 2;
  if (
    item.x < container.x - tolerance
    || item.y < container.y - tolerance
    || item.x + item.width > container.x + container.width + tolerance
    || item.y + item.height > container.y + container.height + tolerance
  ) {
    throw new Error(`${label} overflows its region: container=${JSON.stringify(container)} item=${JSON.stringify(item)}`);
  }
}

async function captureScreenshot(page, name) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });
}

async function chessCoordinatePositions(page) {
  return page.evaluate(() => {
    const positions = {};
    for (const coordinate of document.querySelectorAll(".chess-board-host coords.files coord")) {
      const label = coordinate.textContent?.trim();
      if (label === "a" || label === "h") positions[label] = coordinate.getBoundingClientRect().x;
    }
    return positions;
  });
}

async function assertDesktopInputLayer(page) {
  const state = await page.evaluate(() => {
    const focus = document.querySelector(".focus-panel.is-board-game-panel:not(.is-hidden)");
    const operation = document.querySelector(".operation-panel-desktop button");
    if (!focus || !operation) return null;
    const r = operation.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { focusPointerEvents: getComputedStyle(focus).pointerEvents, operationHit: Boolean(hit?.closest(".operation-panel-desktop")) };
  });
  if (!state || state.focusPointerEvents !== "none" || !state.operationHit) {
    throw new Error(`Desktop Atlas input layer is blocked: ${JSON.stringify(state)}`);
  }
}

/**
 * Board records use the Mind Atlas arrangement only, and their menu drops every
 * surface that cannot describe a game: the layout switcher, node search, the
 * voice and agent entries, the tutorial and the mobile section. This is the
 * whole point of the board menu, so it is measured rather than trusted.
 */
async function assertBoardMenuIsSimplified(page) {
  await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
  const menu = page.locator(".global-context-menu");
  await menu.waitFor();
  for (const name of ["ツリー", "マインドマップ", "カレンダー", "テキストエディター"]) {
    if (await menu.getByRole("button", { name, exact: true }).count()) {
      throw new Error(`The board menu still offers the ${name} layout.`);
    }
  }
  const text = (await menu.textContent()) ?? "";
  for (const fragment of ["全ノードを検索", "AI Partner", "Realtime", "音声設定", "チュートリアル", "モバイル設定"]) {
    if (text.includes(fragment)) throw new Error(`The board menu still offers ${fragment}.`);
  }
  if (await menu.locator('input[type="file"], .language-menu-section').count()) {
    throw new Error("The initial board menu must keep import and language controls behind Show more.");
  }
  await expandBoardMenu(page);
  await menu.locator('input[type="file"]').waitFor({ state: "attached" });
  await menu.locator(".language-menu-section").waitFor({ state: "visible" });
  // Use the menu toggle: Escape belongs to universe navigation when focus
  // leaves the removed Show more button after expansion.
  await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
  await menu.waitFor({ state: "hidden" });
  await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
  await menu.locator(".context-menu-more-button").waitFor({ state: "visible" });
  await page.getByLabel(/Open atlas menu|Mind Atlasメニューを開く/).click();
}

async function expandBoardMenu(page) {
  const menu = page.locator(".global-context-menu");
  await menu.waitFor({ state: "visible" });
  const more = menu.locator(".context-menu-more-button");
  if (await more.count()) await more.click();
}

async function expectTexts(locator, expected, label) {
  const actual = await locator.allTextContents();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label} mismatch: ${JSON.stringify(actual)}`);
}

function rectsOverlap(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function centerOf(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function dragBetween(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}
