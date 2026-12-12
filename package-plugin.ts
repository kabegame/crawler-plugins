#!/usr/bin/env -S deno run -A

/**
 * 批量打包插件为 .kgpg：先跑插件自己的构建，再校验清单、打包。
 *
 * 不依赖任何编译产物（主程序编译之前就要先打好插件）。sharp 用的是主仓库装的那份。
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { spawnSync } from "child_process";
import chalk from "chalk";
import { Command } from "commander";
import { zipSync, type Zippable } from "fflate";
import sharp from "sharp";
import {
  isBannerAsset,
  normalizeAssetPath,
} from "../apps/kabegame/src/utils/assetPath";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 插件目录和输出目录（默认输出到 packed，可通过参数覆盖）
const PLUGIN_DIR = path.join(__dirname, "plugins");
const DEFAULT_OUTPUT_DIR = path.join(__dirname, "packed");

const PLUGIN_ICON_PACKED_SUFFIX = ".icon.png";

const WORKSPACE_ROOT = path.resolve(__dirname, "..");

interface PluginResult {
  name: string;
  success: boolean;
  error?: string;
}

/** 插件包名（= 目录名）的可选前缀；插件 id 是剥离后的值。 */
const PLUGIN_PACKAGE_PREFIX = "kabegame-plugin-";

/**
 * package.json 的 name / 目录名 → 插件 id：剥离可选的 `kabegame-plugin-` 前缀，剥完为空则原样。
 * 与 kabegame-core `plugin::plugin_id_from_package_name` 同构。
 */
function pluginIdFromPackageName(name: string): string {
  return name.startsWith(PLUGIN_PACKAGE_PREFIX) &&
      name.length > PLUGIN_PACKAGE_PREFIX.length
    ? name.slice(PLUGIN_PACKAGE_PREFIX.length)
    : name;
}

/** 命令行给的插件 id（或完整目录名）→ plugins/ 下的目录名。 */
function resolvePluginDirName(arg: string): string {
  const prefixed = PLUGIN_PACKAGE_PREFIX + pluginIdFromPackageName(arg);
  if (fs.existsSync(path.join(PLUGIN_DIR, prefixed))) return prefixed;
  return arg;
}

function commandExists(command: string): boolean {
  const r = spawnSync(command, ["--version"], { stdio: "ignore" });
  return r.status === 0;
}

// @kabegame/plugin-sdk 的 exports 指向 dist/，但 SDK 子仓库只提交 src/；
// 新 checkout 或 SDK 更新后 dist 缺失/过期时，所有 import SDK 的插件都会在
// rspack 解析阶段报 "Can't resolve '@kabegame/plugin-sdk'"。
// 所以在跑任何插件构建前，先确保 SDK 的 dist 是新鲜的。
const SDK_DIR = path.join(WORKSPACE_ROOT, "packages", "kabegame-plugin-sdk");
let sdkEnsured = false;

function ensureSdkBuilt(): void {
  if (sdkEnsured) return;
  sdkEnsured = true;
  const srcDir = path.join(SDK_DIR, "src");
  if (!fs.existsSync(srcDir)) return; // SDK 源码不在（submodule 未拉取等），让后续构建自然报错
  const distEntry = path.join(SDK_DIR, "dist", "index.js");
  let stale = !fs.existsSync(distEntry);
  if (!stale) {
    const distMtime = fs.statSync(distEntry).mtimeMs;
    stale = fs
      .readdirSync(srcDir)
      .some((f) => fs.statSync(path.join(srcDir, f)).mtimeMs > distMtime);
  }
  if (!stale) return;
  console.log(chalk.blue("🔧 构建 @kabegame/plugin-sdk（dist 缺失或过期）..."));
  const r = spawnSync("deno", ["task", "build"], {
    cwd: SDK_DIR,
    stdio: "inherit",
    env: { ...process.env },
  });
  if (r.status !== 0) {
    throw new Error("构建 @kabegame/plugin-sdk 失败");
  }
}

function runPluginBuild(pluginDir: string): void {
  ensureSdkBuilt();

  // deno 优先（项目工具链），npm 次之，bun 兜底
  const [runner, args] = commandExists("deno")
    ? ["deno", ["task", "build"]]
    : commandExists("npm")
      ? ["npm", ["run", "build"]]
      : commandExists("bun")
        ? ["bun", ["run", "build"]]
        : [null, []];
  if (!runner) {
    throw new Error("未找到可用的运行器（deno/npm/bun），无法执行插件构建");
  }

  const r = spawnSync(runner as string, args as string[], {
    cwd: pluginDir,
    stdio: "inherit",
    env: { ...process.env },
  });
  if (r.status !== 0) {
    throw new Error(`插件构建失败: ${path.basename(pluginDir)}`);
  }
}

function cleanupPackedKgpgFiles(
  outputDir: string,
  keepNames: string[] | null = null,
): void {
  if (!fs.existsSync(outputDir)) return;
  const files = fs.readdirSync(outputDir);
  for (const file of files) {
    const filePath = path.join(outputDir, file);
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || !file.endsWith(".kgpg")) continue;

    if (Array.isArray(keepNames)) {
      const stem = path.basename(file, ".kgpg");
      if (keepNames.includes(stem)) continue;
    }
    fs.unlinkSync(filePath);
  }
}

function cleanupPackedPluginIconFiles(
  outputDir: string,
  keepNames: string[] | null = null,
): void {
  if (!fs.existsSync(outputDir)) return;
  const files = fs.readdirSync(outputDir);
  for (const file of files) {
    const filePath = path.join(outputDir, file);
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || !file.endsWith(PLUGIN_ICON_PACKED_SUFFIX)) continue;

    if (Array.isArray(keepNames)) {
      const stem = file.slice(0, -PLUGIN_ICON_PACKED_SUFFIX.length);
      if (keepNames.includes(stem)) continue;
    }
    fs.unlinkSync(filePath);
  }
}

// 以下是 .kgpg 的校验与写出，规则和格式与 Kabegame 命令行的 `plugin pack` 相同，改一边要跟着改另一边。

type Manifest = Record<string, any>;

/** 校验清单本身，返回插件 id。 */
function checkManifest(pkg: Manifest, dirName: string): string {
  if (pkg.kbPackageVersion !== 3) {
    throw new Error("只支持 kbPackageVersion 为 3 的插件");
  }
  if (pkg.name !== dirName) {
    throw new Error(
      `package.json 的 name "${pkg.name}" 必须等于目录名 "${dirName}"`,
    );
  }
  const pluginId = pluginIdFromPackageName(dirName);
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(pluginId)) {
    throw new Error(
      `插件 ID "${pluginId}" 不合规：只能包含 ASCII 字母、数字、_ 和 -，且不超过 64 字节`,
    );
  }
  // 应用把版本编码成每段一个字节的整数，所以每段最大 255
  const version = String(pkg.version).split(".");
  if (
    version.length !== 3 ||
    version.some((part) => !/^\d+$/.test(part) || Number(part) > 255)
  ) {
    throw new Error(
      `插件版本 "${pkg.version}" 不合规：需要 major.minor.patch 形式，每段不超过 255`,
    );
  }
  if (!/^>=\s*\d+\.\d+\.\d+$/.test(String(pkg.engines?.kabegame).trim())) {
    throw new Error('engines.kabegame 必须写成 ">= X.Y.Z"');
  }
  if (!["v8", "webview"].includes(pkg.kbBackend ?? "v8")) {
    throw new Error(`不支持的 kbBackend: ${pkg.kbBackend}`);
  }
  if ("kbDocAssets" in pkg) {
    throw new Error("kbDocAssets 已停止支持，改用 kbAssets（路径数组）");
  }
  if ("kbMetadataMigrations" in pkg) {
    throw new Error("kbMetadataMigrations 已停止支持，改用 kbMetadataMigration");
  }
  checkVarDefs(pkg.kbConfig ?? []);
  return pluginId;
}

/** 变量定义：key 与选项不重复，`when` 依赖不成环。 */
function checkVarDefs(defs: Manifest[]): void {
  const indexes = new Map<string, number>();
  for (const [index, def] of defs.entries()) {
    if (!def.key) throw new Error(`kbConfig[${index}] 缺少 key`);
    if (!Object.keys(def).some((key) => /^name(\.|$)/.test(key))) {
      throw new Error(`变量 "${def.key}" 缺少 name`);
    }
    if (indexes.has(def.key)) throw new Error(`变量 key "${def.key}" 重复`);
    indexes.set(def.key, index);

    const variables = (def.options ?? []).map((option: any) =>
      option.variable ?? option
    );
    if (new Set(variables).size !== variables.length) {
      throw new Error(`变量 "${def.key}" 的选项重复`);
    }
  }

  const done = new Set<number>();
  const visit = (node: number, stack: number[]): void => {
    if (done.has(node)) return;
    if (stack.includes(node)) {
      const cycle = [...stack.slice(stack.indexOf(node)), node];
      throw new Error(
        `when 依赖成环: ${cycle.map((index) => defs[index].key).join(" -> ")}`,
      );
    }
    const def = defs[node];
    for (const { when } of [def, ...(def.options ?? [])]) {
      for (const key of Object.keys(when ?? {})) {
        const dep = indexes.get(key);
        if (dep !== undefined) visit(dep, [...stack, node]);
      }
    }
    done.add(node);
  };
  defs.forEach((_, index) => visit(index, []));
}

/** 清单引用的文件（ZIP 内路径 → 磁盘路径），边收边校验；没被引用的不进包。 */
function collectFiles(pluginDir: string, pkg: Manifest): Map<string, string> {
  const files = new Map<string, string>();
  const add = (field: string, relPath: string): string => {
    if (
      typeof relPath !== "string" ||
      /^$|^[\\/]|:[\\/]|(^|[\\/])\.\.([\\/]|$)/.test(relPath)
    ) {
      throw new Error(`${field} 必须是插件目录内的相对路径: "${relPath}"`);
    }
    const file = path.join(pluginDir, relPath);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${field} 引用的文件不存在: ${relPath}`);
    }
    files.set(relPath, file);
    return file;
  };

  add("package.json", "package.json");
  const main = add("main", pkg.main);
  if (!fs.readFileSync(main, "utf-8").trim()) {
    throw new Error(`main 脚本不能为空: ${pkg.main}`);
  }
  if (pkg.kbMetadataMigration && !pkg.kbMetadataMigration.endsWith(".js")) {
    throw new Error("kbMetadataMigration 必须是 .js 脚本");
  }
  for (const field of [
    "kbIcon",
    "kbDescriptionTemplate",
    "kbMetadataMigration",
  ]) {
    if (pkg[field]) add(field, pkg[field]);
  }
  for (const field of ["kbRecommendedConfigs", "kbPathQLProviders"]) {
    for (const relPath of pkg[field] ?? []) add(field, relPath);
  }

  const assets = new Set<string>();
  let assetBytes = 0;
  for (const raw of pkg.kbAssets ?? []) {
    const asset = normalizeAssetPath(raw);
    if (!asset) throw new Error(`kbAssets 里有不合法的路径: "${raw}"`);
    if (assets.has(asset)) throw new Error(`kbAssets 里有重复: ${asset}`);
    if (!/\.(jpe?g|png|gif|webp|bmp)$/i.test(asset)) {
      throw new Error(
        `kbAssets 不支持这种文件: ${asset}（仅 jpg / jpeg / png / gif / webp / bmp）`,
      );
    }
    const { size } = fs.statSync(add("kbAssets", asset));
    if (size > 2 * 1024 * 1024) {
      throw new Error(`kbAssets 超过 2 MB: ${asset}（${size} 字节）`);
    }
    assets.add(asset);
    assetBytes += size;
  }
  if (assetBytes > 10 * 1024 * 1024) {
    console.warn(
      chalk.yellow(
        `⚠️  ${pkg.name}: kbAssets 总共超过 10 MB，应用会跳过超出的部分`,
      ),
    );
  }

  // 文档里的本地图片都要在 kbAssets 里声明；banner 图是「源」页面的橱窗图，本来就不进文档
  const unused = new Set([...assets].filter((asset) => !isBannerAsset(asset)));
  for (const field of ["kbDoc", "kbChangelog"]) {
    for (const relPath of Object.values<string>(pkg[field] ?? {})) {
      const markdown = fs.readFileSync(add(field, relPath), "utf-8");
      for (const [, image, img] of markdown.matchAll(
        /!\[[^\]]*\]\(([^)]+)\)|<img[^>]+src=["']([^"']+)["']/g,
      )) {
        const asset = normalizeAssetPath(image ?? img);
        if (!asset) continue;
        if (!assets.has(asset)) {
          throw new Error(
            `${relPath} 引用了没有在 kbAssets 声明的图片: ${asset}`,
          );
        }
        unused.delete(asset);
      }
    }
  }
  for (const asset of unused) {
    console.warn(
      chalk.yellow(`⚠️  ${pkg.name}: kbAssets 声明了但没有文档引用: ${asset}`),
    );
  }
  return files;
}

const KGPG_META_SIZE = 64;
const KGPG_ICON_SIDE = 128;
const KGPG_HEADER_SIZE = KGPG_META_SIZE + KGPG_ICON_SIDE * KGPG_ICON_SIDE * 3;

/** 固定长度的头部：64 字节 meta + 128×128 RGB24 图标（没有图标时全 0）。读取端是 kabegame-core 的 `kgpg.rs`。 */
async function kgpgHeader(iconFile?: string): Promise<Buffer> {
  const header = Buffer.alloc(KGPG_HEADER_SIZE);
  header.write("KGPG");
  header.writeUInt16LE(3, 4); // 容器版本
  header.writeUInt16LE(KGPG_META_SIZE, 6);
  header.writeUInt16LE(KGPG_ICON_SIDE, 8);
  header.writeUInt16LE(KGPG_ICON_SIDE, 10);
  header.writeUInt8(1, 12); // 像素格式：1 = RGB24
  header.writeBigUInt64LE(BigInt(KGPG_HEADER_SIZE), 16); // ZIP 的起始偏移
  if (iconFile) {
    // 先丢掉透明通道、得到纯 RGB 再缩放：带着透明通道缩放时 sharp 会按透明度预乘，透明处会变黑
    const { data, info } = await sharp(iconFile)
      .toColourspace("srgb")
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    const rgb = await sharp(data, { raw: { width, height, channels } })
      .resize(KGPG_ICON_SIDE, KGPG_ICON_SIDE, {
        fit: "fill",
        kernel: "lanczos3",
      })
      .raw()
      .toBuffer();
    header.writeUInt8(1, 13); // 标志位：bit0 = 有图标
    header.set(rgb, KGPG_META_SIZE);
  }
  return header;
}

/** 产物只由内容决定：条目按路径排序，修改时间与权限固定。 */
function zipFiles(files: Map<string, string>): Uint8Array {
  const entries: Zippable = {};
  for (const name of [...files.keys()].sort()) {
    entries[name] = [
      fs.readFileSync(files.get(name)!),
      {
        level: 6,
        mtime: new Date(1980, 0, 1),
        os: 3,
        attrs: (0o100644 << 16) >>> 0,
      },
    ];
  }
  return zipSync(entries);
}

/** 构建并打包一个插件，产物是 `<outputDir>/<插件 id>.kgpg`。 */
async function packagePlugin(
  pluginDir: string,
  outputDir: string,
): Promise<void> {
  const pkg: Manifest = JSON.parse(
    fs.readFileSync(path.join(pluginDir, "package.json"), "utf-8"),
  );
  const pluginId = checkManifest(pkg, path.basename(pluginDir));
  if (pkg.scripts?.build) runPluginBuild(pluginDir);

  const files = collectFiles(pluginDir, pkg);
  const header = await kgpgHeader(files.get(pkg.kbIcon));
  const bytes = Buffer.concat([header, zipFiles(files)]);
  fs.writeFileSync(path.join(outputDir, `${pluginId}.kgpg`), bytes);
  const sizeKB = (bytes.length / 1024).toFixed(2);
  console.log(chalk.green(`✅ ${pluginId}.kgpg (${sizeKB} KB)`));
}

async function packageAllPlugins(outputDir: string): Promise<void> {
  console.log(chalk.blue("📦 开始打包插件...\n"));

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  } else {
    // 清空输出目录中的 .kgpg 文件
    cleanupPackedKgpgFiles(outputDir, null);
    // 旧的 <id>.icon.png 已废弃，清理掉，避免残留干扰发布
    cleanupPackedPluginIconFiles(outputDir, null);
  }

  // 读取插件目录下的所有文件夹
  const entries = fs.readdirSync(PLUGIN_DIR, { withFileTypes: true });
  const pluginDirs = entries
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      // 排除非插件目录
      const dirName = entry.name;
      return (
        dirName !== "node_modules" &&
        dirName !== "packed" &&
        dirName !== ".git" &&
        dirName !== "plugins"
      );
    })
    .map((entry) => entry.name);

  if (pluginDirs.length === 0) {
    console.log(chalk.yellow("⚠️  未找到任何插件目录"));
    process.exit(0);
  }

  console.log(chalk.cyan(`找到 ${pluginDirs.length} 个插件目录:\n`));

  // 打包每个插件
  const promises = pluginDirs.map(async (dirName) => {
    const pluginDir = path.join(PLUGIN_DIR, dirName);
    const pluginName = pluginIdFromPackageName(dirName);

    try {
      await packagePlugin(pluginDir, outputDir);
      // v3：不再输出 <id>.icon.png（图标在 .kgpg 固定头部）
      return { name: pluginName, success: true };
    } catch (error) {
      console.error(chalk.red(`❌ ${pluginName}: ${(error as Error).message}`));
      return {
        name: pluginName,
        success: false,
        error: (error as Error).message,
      };
    }
  });

  const results = await Promise.all(promises);

  // 输出总结
  console.log(chalk.blue("\n📊 打包总结:"));
  const successCount = results.filter((r) => r.success).length;
  const failCount = results.filter((r) => !r.success).length;

  console.log(chalk.green(`   ✅ 成功: ${successCount}`));
  if (failCount > 0) {
    console.log(chalk.red(`   ❌ 失败: ${failCount}`));
  }
  console.log(chalk.cyan(`\n📁 输出目录: ${outputDir}\n`));

  if (failCount > 0) {
    process.exit(1);
  }
}

async function packageSinglePlugin(
  pluginName: string,
  outputDir: string,
): Promise<void> {
  console.log(chalk.blue(`📦 开始打包插件: ${pluginName}\n`));

  // 参数可以是插件 id（wallhaven）或完整目录名（kabegame-plugin-wallhaven）
  const pluginDir = path.join(PLUGIN_DIR, resolvePluginDirName(pluginName));
  pluginName = pluginIdFromPackageName(path.basename(pluginDir));

  // 检查插件目录是否存在
  if (!fs.existsSync(pluginDir)) {
    console.error(chalk.red(`❌ 插件目录不存在: ${pluginDir}`));
    process.exit(1);
  }

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  try {
    await packagePlugin(pluginDir, outputDir);
    console.log(chalk.cyan(`\n📁 输出目录: ${outputDir}\n`));
  } catch (error) {
    console.error(chalk.red(`❌ 打包失败: ${(error as Error).message}`));
    process.exit(1);
  }
}

async function packageOnlyPlugins(
  pluginNames: string[],
  outputDir: string,
): Promise<void> {
  // 参数可以是插件 id 或完整目录名，统一成 id（输出文件名 / 保留列表都按 id）
  pluginNames = pluginNames.map(pluginIdFromPackageName);
  console.log(
    chalk.blue(
      `📦 开始打包指定插件 (${pluginNames.length} 个): ${pluginNames.join(
        ", ",
      )}\n`,
    ),
  );

  // 确保输出目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  } else {
    // 只保留目标插件（避免开发模式下"残留旧插件"被应用读到）
    cleanupPackedKgpgFiles(outputDir, pluginNames);
    // 旧的 <id>.icon.png 已废弃，清理掉
    cleanupPackedPluginIconFiles(outputDir, pluginNames);
  }

  const results: PluginResult[] = [];
  for (const pluginName of pluginNames) {
    const pluginDir = path.join(PLUGIN_DIR, resolvePluginDirName(pluginName));
    if (!fs.existsSync(pluginDir)) {
      console.error(chalk.red(`❌ 插件目录不存在: ${pluginDir}`));
      results.push({
        name: pluginName,
        success: false,
        error: "plugin dir not found",
      });
      continue;
    }
    try {
      await packagePlugin(pluginDir, outputDir);
      results.push({ name: pluginName, success: true });
    } catch (error) {
      console.error(chalk.red(`❌ ${pluginName}: ${(error as Error).message}`));
      results.push({
        name: pluginName,
        success: false,
        error: (error as Error).message,
      });
    }
  }

  console.log(chalk.blue("\n📊 打包总结:"));
  const successCount = results.filter((r) => r.success).length;
  const failCount = results.filter((r) => !r.success).length;
  console.log(chalk.green(`   ✅ 成功: ${successCount}`));
  if (failCount > 0) console.log(chalk.red(`   ❌ 失败: ${failCount}`));
  console.log(chalk.cyan(`\n📁 输出目录: ${outputDir}\n`));

  if (failCount > 0) process.exit(1);
}

// 创建 Commander 程序
const program = new Command();

program
  .name("package-plugin.ts")
  .description("打包插件为 .kgpg 格式")
  .version("1.0.0")
  // 统一使用 --out-dir，支持多种别名格式
  .option("--out-dir <dir>", "输出目录（默认: packed）")
  .option("--outDir <dir>", "输出目录（别名）")
  .option("--output-dir <dir>", "输出目录（别名）")
  .option("--outputDir <dir>", "输出目录（别名）")
  .option(
    "--only <plugins...>",
    "只打包指定插件 id（会清理 packed 下的其它 .kgpg）",
  )
  .option("--plugins <plugins...>", "只打包指定插件（--only 的别名）")
  .argument("[pluginName]", "插件 id 或目录名（如 wallhaven / kabegame-plugin-wallhaven；提供则只打包该插件）")
  .action(async (pluginName, options) => {
    // 处理输出目录：统一从 --out-dir 及其别名中获取
    // commander 会将 --out-dir 和 --outDir 都映射到 options.outDir
    // 将 --output-dir 和 --outputDir 都映射到 options.outputDir
    let outputDir = DEFAULT_OUTPUT_DIR;
    const outDirValue = options.outDir || options.outputDir;
    if (outDirValue) {
      outputDir = path.resolve(process.cwd(), outDirValue);
    }

    if (outputDir !== DEFAULT_OUTPUT_DIR) {
      console.log(chalk.cyan(`📁 使用自定义输出目录: ${outputDir}\n`));
    }

    // 处理插件列表：统一从 --only 或 --plugins 获取
    const pluginList = options.only || options.plugins || [];

    // 判断模式：--only/--plugins -> only 模式，pluginName -> single 模式，否则 -> all 模式
    if (pluginList.length > 0) {
      // --only/--plugins 模式
      const pluginNames = pluginList
        .flatMap((s: string) => s.split(","))
        .map((s: string) => s.trim())
        .filter(Boolean);
      if (pluginNames.length === 0) {
        console.error(
          chalk.red("❌ 参数错误：--only/--plugins 后必须提供至少一个插件名"),
        );
        process.exit(1);
      }
      await packageOnlyPlugins(pluginNames, outputDir);
    } else if (pluginName && !pluginName.startsWith("-")) {
      // 单个插件模式
      await packageSinglePlugin(pluginName, outputDir);
    } else {
      // 打包所有插件
      await packageAllPlugins(outputDir);
    }
  });

// 解析命令行参数
program.parse();
