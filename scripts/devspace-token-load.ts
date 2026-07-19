import { countTokens, decode, encode } from "gpt-tokenizer";

const DEFAULT_TARGET_TOKENS = 2_000;
const DEFAULT_LINE_WIDTH_TOKENS = 80;
const HARD_SAFETY_CAP_TOKENS = 100_000;

type Shape = "single-line" | "lines";

interface Options {
  targetTokens: number;
  id: string;
  shape: Shape;
  lineWidthTokens: number;
}

function optionValue(value: string | undefined, name: string): string {
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value.`);
  }
  return value;
}

function positiveInteger(value: string | undefined, name: string): number {
  const parsed = Number(optionValue(value, name));
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  let targetTokens = DEFAULT_TARGET_TOKENS;
  let id = `load-${Date.now()}`;
  let shape: Shape = "single-line";
  let lineWidthTokens = DEFAULT_LINE_WIDTH_TOKENS;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];

    if (argument === "--tokens") {
      targetTokens = positiveInteger(value, "--tokens");
      index += 1;
      continue;
    }
    if (argument === "--id") {
      id = optionValue(value, "--id")
        .trim()
        .replace(/[^A-Za-z0-9._-]/g, "_");
      index += 1;
      continue;
    }
    if (argument === "--shape") {
      const shapeValue = optionValue(value, "--shape");
      if (shapeValue !== "single-line" && shapeValue !== "lines") {
        throw new Error("--shape must be single-line or lines.");
      }
      shape = shapeValue;
      index += 1;
      continue;
    }
    if (argument === "--line-width-tokens") {
      lineWidthTokens = positiveInteger(value, "--line-width-tokens");
      index += 1;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      process.stdout.write(
        [
          "Generate controlled DevSpace tool output measured with gpt-tokenizer's o200k_base-compatible encoding.",
          "",
          "Usage:",
          "  npm run load:tokens -- --tokens 4000 --id test-01",
          "",
          "Options:",
          "  --tokens <n>              Target token count, including markers. Default: 2000.",
          "  --id <text>               Marker identifier.",
          "  --shape single-line|lines Output shape. Default: single-line.",
          "  --line-width-tokens <n>   Approximate tokens per line for lines mode. Default: 80.",
          `  Hard safety cap: ${HARD_SAFETY_CAP_TOKENS} tokens.`,
          "",
        ].join("\n"),
      );
      process.exit(0);
    }

    throw new Error(`Unknown argument: ${argument}`);
  }

  if (targetTokens > HARD_SAFETY_CAP_TOKENS) {
    throw new Error(
      `Refusing ${targetTokens} tokens. Hard safety cap is ${HARD_SAFETY_CAP_TOKENS}.`,
    );
  }

  return { targetTokens, id, shape, lineWidthTokens };
}

function makeFillerTokenIds(count: number, shape: Shape, lineWidthTokens: number): number[] {
  const spaceXToken = encode(" x");
  const newlineToken = encode("\n");
  if (spaceXToken.length !== 1 || newlineToken.length !== 1) {
    throw new Error("Tokenizer assumptions changed: expected single-token filler and newline.");
  }

  const result: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (
      shape === "lines" &&
      index > 0 &&
      index % lineWidthTokens === 0
    ) {
      result.push(newlineToken[0]);
    } else {
      result.push(spaceXToken[0]);
    }
  }
  return result;
}

function generateExactTokenText(options: Options): string {
  const prefix =
    `DEVSPACE_TOKEN_LOAD_BEGIN id=${options.id} ` +
    `target_o200k_tokens=${options.targetTokens} shape=${options.shape}\n`;
  const suffix =
    `\nDEVSPACE_TOKEN_LOAD_END id=${options.id} ` +
    `target_o200k_tokens=${options.targetTokens}\n`;

  const prefixIds = encode(prefix);
  const suffixIds = encode(suffix);
  let fillerCount = options.targetTokens - prefixIds.length - suffixIds.length;
  if (fillerCount < 1) {
    throw new Error(
      `Target ${options.targetTokens} is too small for the required markers; use at least ${prefixIds.length + suffixIds.length + 1}.`,
    );
  }

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const tokenIds = [
      ...prefixIds,
      ...makeFillerTokenIds(fillerCount, options.shape, options.lineWidthTokens),
      ...suffixIds,
    ];
    const text = decode(tokenIds);
    const actualTokens = countTokens(text);
    if (actualTokens === options.targetTokens) return text;

    fillerCount += options.targetTokens - actualTokens;
    if (fillerCount < 1) {
      throw new Error("Unable to fit markers within the requested token count.");
    }
  }

  throw new Error("Unable to converge on the requested token count.");
}

try {
  const options = parseOptions(process.argv.slice(2));
  const text = generateExactTokenText(options);
  const actualTokens = countTokens(text);
  if (actualTokens !== options.targetTokens) {
    throw new Error(
      `Internal verification failed: generated ${actualTokens}, expected ${options.targetTokens}.`,
    );
  }
  process.stdout.write(text);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`devspace-token-load: ${message}\n`);
  process.exitCode = 1;
}
