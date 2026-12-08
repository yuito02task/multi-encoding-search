import * as childProcess from 'child_process';
import * as readline from 'readline';
import * as path from 'path';
import { SearchOptions, FileSearchResult, SearchMatch, SupportedEncoding, Submatch } from './types';
import { EncodingDetector } from './encodingDetector';

/** 検索結果の最大表示件数 */
const MAX_MATCH_LIMIT = 10000;

/** デフォルトで自動検索する対象文字コード一覧 (日本語主要文字コード) */
const DEFAULT_TARGET_ENCODINGS: SupportedEncoding[] = ['utf-8', 'euc-jp', 'shift_jis'];

/**
 * ripgrep の JSON 出力におけるマッチデータ構造
 */
interface RgMatchData {
  path: { text: string };
  lines: { text: string };
  line_number: number;
  submatches: Array<{
    match: { text: string };
    start: number;
    end: number;
  }>;
}

/**
 * 内部管理用の拡張マッチ情報 (品質スコア付き)
 */
interface SearchMatchInternal extends SearchMatch {
  qualityScore: number;
}

/**
 * 行単位の内部管理グループ (文字コード品質スコア付き)
 */
interface LineGroupInternal {
  qualityScore: number;
  matches: SearchMatchInternal[];
}

/**
 * 内部管理用のファイル検索結果 (行グループマップ付き)
 */
interface FileSearchResultInternal extends FileSearchResult {
  lineGroups: Map<number, LineGroupInternal>;
}

/**
 * ファイルパスの包含・除外判定を行うフィルタインターフェース
 */
interface PathFilter {
  shouldInclude(relativePath: string): boolean;
  isExcluded(relativePath: string): boolean;
}

/**
 * ripgrep プロセスを実行し、結果をパースするランナークラス
 */
export class RipgrepRunner {
  private activeProcesses: childProcess.ChildProcess[] = [];
  private isCancelledByUser = false;

  /**
   * 複数エンコーディングで並行検索を実行する
   * @param rgPath ripgrep実行ファイルのパス
   * @param workspaceFolders 検索対象のワークスペースルートパス一覧
   * @param options 検索条件オプション
   * @param onProgress 検索結果が追加されたときのコールバック
   * @param onComplete 検索完了時のコールバック
   * @param onError エラー発生時のコールバック
   */
  public search(
    rgPath: string,
    workspaceFolders: string[],
    options: SearchOptions,
    onProgress: (results: FileSearchResult[], totalMatches: number, totalFiles: number, isTruncated: boolean) => void,
    onComplete: (totalMatches: number, totalFiles: number, isTruncated: boolean) => void,
    onError: (errorMessage: string, errorType?: 'rgNotFound' | 'invalidRegex' | 'other') => void
  ): void {
    // 実行中のプロセスがあれば先にキャンセル
    this.cancel();

    this.isCancelledByUser = false;

    // 含める/除外するファイルパターン用のパスフィルタを事前構築
    const pathFilter = this.createPathFilter(options);

    // 「開いているエディターでのみ検索」または「変更されたファイルのみ検索 (ソース管理)」が有効な場合の対象ファイル解決
    const targetFilePaths = this.resolveTargetFilePaths(options, workspaceFolders, pathFilter);
    if (targetFilePaths !== null && targetFilePaths.length === 0) {
      onComplete(0, 0, false);
      return;
    }

    // 検索対象の文字コード一覧 (指定がなければデフォルトの日本語主要3文字コード)
    const encodingsToSearch: SupportedEncoding[] =
      options.targetEncodings && options.targetEncodings.length > 0
        ? options.targetEncodings
        : DEFAULT_TARGET_ENCODINGS;

    // 検索結果を蓄積するマップ (ファイルパス -> FileSearchResultInternal)
    const fileResultMap = new Map<string, FileSearchResultInternal>();
    // 除外判定済みファイルパスのキャッシュ (同一ファイルに対する重複判定を回避)
    const excludedFileCache = new Set<string>();

    let totalMatchCount = 0;
    let isTruncated = false;
    let completedCount = 0;
    let hasReportedError = false;

    // 段階的な進捗更新のためのスロットリング用タイマー
    let progressUpdateTimer: NodeJS.Timeout | null = null;
    let hasNotifiedInitialProgress = false;

    const notifyProgress = () => {
      // 最初のヒット時は待ち時間なしで即座にUIに反映して体感速度を高める
      if (!hasNotifiedInitialProgress) {
        hasNotifiedInitialProgress = true;
        const results = this.getSortedResults(fileResultMap);
        onProgress(results, totalMatchCount, results.length, isTruncated);
        return;
      }

      if (progressUpdateTimer) {
        return;
      }

      progressUpdateTimer = setTimeout(() => {
        progressUpdateTimer = null;
        const results = this.getSortedResults(fileResultMap);
        onProgress(results, totalMatchCount, results.length, isTruncated);
      }, 80);
    };

    // 各エンコーディングに対して ripgrep プロセスを起動
    for (const encoding of encodingsToSearch) {
      const args = this.buildRipgrepArgs(options, workspaceFolders, encoding, targetFilePaths);

      try {
        const proc = childProcess.spawn(rgPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });

        this.activeProcesses.push(proc);

        // stdout を行単位で読み込む
        const rl = readline.createInterface({
          input: proc.stdout,
          crlfDelay: Infinity
        });

        rl.on('line', (line: string) => {
          if (!line.trim() || isTruncated) {
            return;
          }

          try {
            const parsed = JSON.parse(line);
            if (parsed.type === 'match' && parsed.data) {
              const matchData = parsed.data as RgMatchData;
              const addedCount = this.handleMatchData(
                matchData,
                workspaceFolders,
                fileResultMap,
                encoding,
                pathFilter,
                excludedFileCache
              );

              if (addedCount > 0) {
                totalMatchCount += addedCount;

                // 上限件数に達した場合は全プロセスを停止
                if (totalMatchCount >= MAX_MATCH_LIMIT) {
                  isTruncated = true;
                  this.cancel();
                }

                notifyProgress();
              } else if (addedCount < 0) {
                totalMatchCount += addedCount;
                notifyProgress();
              }
            }
          } catch (parseError) {
            console.warn('ripgrep JSON パース失敗:', parseError, line);
          }
        });

        // 標準エラー出力の収集
        let stderrOutput = '';
        proc.stderr.on('data', (chunk: Buffer) => {
          stderrOutput += chunk.toString();
        });

        // 起動エラー
        proc.on('error', (err: NodeJS.ErrnoException) => {
          if (hasReportedError) {
            return;
          }
          hasReportedError = true;

          if (progressUpdateTimer) {
            clearTimeout(progressUpdateTimer);
          }

          if (err.code === 'ENOENT') {
            onError(
              `ripgrep が見つかりませんでした (${rgPath})。設定「multiEncodingSearch.rgPath」で正しいパスを指定してください。`,
              'rgNotFound'
            );
          } else {
            onError(`ripgrep の起動中にエラーが発生しました: ${err.message}`, 'other');
          }
        });

        // プロセス終了時
        proc.on('close', (code: number | null) => {
          completedCount++;

          // 異常終了時のエラーハンドリング (まだ報告していない場合)
          if (!hasReportedError && !this.isCancelledByUser && code !== null && code > 1 && !isTruncated) {
            if (code === -4057 || code === -2) {
              hasReportedError = true;
              onError(
                `ripgrep (rg) が見つかりませんでした。ripgrep をインストールするか、VS Code設定「multiEncodingSearch.rgPath」で rg.exe のフルパスを指定してください。`,
                'rgNotFound'
              );
              return;
            }

            if (
              stderrOutput.includes('regex parse error') ||
              stderrOutput.includes('syntax error') ||
              stderrOutput.includes('PCRE2: error compiling pattern')
            ) {
              hasReportedError = true;
              onError(stderrOutput.trim(), 'invalidRegex');
              return;
            }
          }

          // 全エンコーディングの検索が完了した場合
          if (completedCount >= encodingsToSearch.length) {
            if (progressUpdateTimer) {
              clearTimeout(progressUpdateTimer);
            }

            this.activeProcesses = [];

            // すでにエラーが通知されているか、ユーザーキャンセル時は完了通知を送らない
            if (this.isCancelledByUser || hasReportedError) {
              return;
            }

            const results = this.getSortedResults(fileResultMap);
            onProgress(results, totalMatchCount, results.length, isTruncated);
            onComplete(totalMatchCount, results.length, isTruncated);
          }
        });
      } catch (spawnException: any) {
        if (!hasReportedError) {
          hasReportedError = true;
          onError(`検索プロセスの起動に失敗しました: ${spawnException.message}`, 'other');
        }
      }
    }
  }

  /**
   * テキスト行のデコード品質スコアを算出する
   * 文字化け (置換文字 \uFFFD や不正文字) は大幅減点、日本語・ハングル・漢字等が正しく読めている場合は加点
   */
  private calculateQualityScore(lineText: string): number {
    let score = 0;

    // 1. Unicode 置換文字 (\uFFFD, \uFFFE, \u0000) のチェック (文字化けの決定打)
    const replacementChars = lineText.match(/[\uFFFD\uFFFE\u0000]/g);
    if (replacementChars) {
      score -= replacementChars.length * 100;
    }

    // 2. 不正制御文字 (\x01-\x08, \x0B, \x0C, \x0E-\x1F) のチェック
    const controlChars = lineText.match(/[\x01-\x08\x0B\x0C\x0E-\x1F]/g);
    if (controlChars) {
      score -= controlChars.length * 50;
    }

    // 3. 正常な日本語文字 (ひらがな・カタカナ・日本語約物) のチェック
    const japaneseKana = lineText.match(/[\u3040-\u309F\u30A0-\u30FF\u3000-\u303F]/g);
    if (japaneseKana) {
      score += Math.min(50, japaneseKana.length * 6);
    }

    // 4. 正常なハングル文字 (音節・字母) のチェック
    const koreanHangul = lineText.match(/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g);
    if (koreanHangul) {
      score += Math.min(60, koreanHangul.length * 6);
    }

    // 5. 正常な CJK 漢字のチェック
    const cjkIdeographs = lineText.match(/[\u4E00-\u9FAF\u3400-\u4DBF]/g);
    if (cjkIdeographs) {
      score += Math.min(40, cjkIdeographs.length * 4);
    }

    // 6. 半角カナ文字化けの判定 (SJIS/EUC-JP の誤デコードで発生する大量の連続半角カナ)
    const halfWidthKana = lineText.match(/[\uFF61-\uFF9F]/g);
    if (halfWidthKana) {
      // ひらがな・ハングル・漢字が皆無で半角カナだけが連続している場合は文字化けの可能性が高い
      if ((!japaneseKana || japaneseKana.length === 0) && (!koreanHangul || koreanHangul.length === 0) && (!cjkIdeographs || cjkIdeographs.length === 0)) {
        score -= halfWidthKana.length * 10;
      }
    }

    return score;
  }

  /**
   * 1件の ripgrep マッチデータを FileSearchResult にマッピング・同一行内複数マッチの個別展開・文字コード品質評価して格納する
   * @returns 追加・変更されたマッチ数 (新規行なら追加数、置換なら差分、破棄なら 0)
   */
  private handleMatchData(
    matchData: RgMatchData,
    workspaceFolders: string[],
    fileResultMap: Map<string, FileSearchResultInternal>,
    encoding: SupportedEncoding,
    pathFilter: PathFilter,
    excludedFileCache: Set<string>
  ): number {
    const filePath = matchData.path.text;

    // 既に除外済みと判定したファイルは即座にスキップ
    if (excludedFileCache.has(filePath)) {
      return 0;
    }

    // 初回出現のファイルに対して除外・包含フィルタの最終チェックを実施 (環境差や直接パス指定時の漏れを防止)
    if (!fileResultMap.has(filePath)) {
      const relativePath = this.getRelativePath(filePath, workspaceFolders);
      if (pathFilter.isExcluded(relativePath)) {
        excludedFileCache.add(filePath);
        return 0;
      }
    }

    const lineNumber = matchData.line_number;

    // 行テキストの改行文字を削除
    const rawLineText = matchData.lines.text.replace(/\r?\n$/, '');

    // 先頭のインデント (空白・タブ) をトリムしてコード内容を見やすくする (VS Code 標準検索と同様)
    const indentMatch = rawLineText.match(/^[ \t]+/);
    const leadingIndentLength = indentMatch ? indentMatch[0].length : 0;
    const cleanLineText = leadingIndentLength > 0 ? rawLineText.substring(leadingIndentLength) : rawLineText;

    // ripgrep のバイトオフセットを JavaScript / VS Code の文字インデックス (UTF-16) に変換
    const convertedSubmatches: Submatch[] = [];
    let charSearchCursor = 0;

    for (let i = 0; i < matchData.submatches.length; i++) {
      const sub = matchData.submatches[i];
      const matchText = sub.match.text;

      // トリム後の表示用行テキスト内での出現位置を検索 (行内の前のマッチ位置以降から探す)
      const foundIndex = cleanLineText.indexOf(matchText, charSearchCursor);

      if (foundIndex !== -1) {
        convertedSubmatches.push({
          matchText,
          start: foundIndex,
          end: foundIndex + matchText.length
        });
        charSearchCursor = foundIndex + matchText.length;
      } else {
        // 万が一 indexOf で見つからない場合のフォールバック (インデント分を安全に減算)
        const fallbackStart = Math.max(0, sub.start - leadingIndentLength);
        const fallbackEnd = Math.max(fallbackStart + matchText.length, sub.end - leadingIndentLength);
        convertedSubmatches.push({
          matchText,
          start: fallbackStart,
          end: fallbackEnd
        });
      }
    }

    // ファイル検索結果オブジェクトの取得または新規作成
    let fileResult = fileResultMap.get(filePath);
    if (!fileResult) {
      const relativePath = this.getRelativePath(filePath, workspaceFolders);
      const parsedPath = path.posix.parse(relativePath);
      const fileName = parsedPath.base;
      const dirPath = parsedPath.dir === '.' ? '' : parsedPath.dir;

      // ファイル全体の文字コードを実ファイルから直接正確に判定
      const detectedFileEncoding = EncodingDetector.detect(filePath);

      fileResult = {
        filePath,
        relativePath,
        fileName,
        dirPath,
        matches: [],
        primaryEncoding: detectedFileEncoding,
        lineGroups: new Map<number, LineGroupInternal>()
      };
      fileResultMap.set(filePath, fileResult);
    }

    // 行テキストの品質スコアを算出 (文字化けの有無、日本語の正確さ)
    let qualityScore = this.calculateQualityScore(cleanLineText);
    if (fileResult.primaryEncoding && encoding === fileResult.primaryEncoding) {
      qualityScore += 30;
    }

    // VS Code 標準準拠: 同一行に複数のマッチが含まれる場合、それぞれを独立した検索結果項目として生成
    const matchesForThisLine: SearchMatchInternal[] = [];

    if (convertedSubmatches.length > 0) {
      for (let idx = 0; idx < convertedSubmatches.length; idx++) {
        const sub = convertedSubmatches[idx];
        // 元の行での出現位置 (ジャンプ用 1 始まり文字インデックス)
        const colNumber = leadingIndentLength + sub.start + 1;
        matchesForThisLine.push({
          id: `${lineNumber}:${idx}:${colNumber}`,
          lineNumber,
          columnNumber: colNumber,
          lineText: cleanLineText,
          submatches: [sub], // この項目でハイライトすべきサブマッチ
          encoding: encoding, // 実際にヒットした ripgrep のエンコーディングを正確に設定
          qualityScore
        });
      }
    } else {
      // サブマッチが空の場合のフォールバック
      matchesForThisLine.push({
        id: `${lineNumber}:0:1`,
        lineNumber,
        columnNumber: 1,
        lineText: cleanLineText,
        submatches: [],
        encoding: encoding,
        qualityScore
      });
    }

    // 同一ファイルの同一行番号 (lineNumber) がすでに登録されているか確認
    const existingGroup = fileResult.lineGroups.get(lineNumber);

    if (existingGroup) {
      // 既存の行が存在する場合: 品質の高い方を優先して採用する
      if (qualityScore > existingGroup.qualityScore) {
        // 新しいマッチの方が品質が高い (文字化けなし、より正確なデコード) -> 既存の行のマッチ群を置換
        const oldCount = existingGroup.matches.length;
        // 既存マッチを matches 配列から除外
        fileResult.matches = fileResult.matches.filter((m) => m.lineNumber !== lineNumber);
        // 新しいマッチを追加
        fileResult.matches.push(...matchesForThisLine);
        fileResult.lineGroups.set(lineNumber, {
          qualityScore,
          matches: matchesForThisLine
        });
        // ファイルの主要文字コードを最高品質マッチ群に合わせて同期・最適化
        this.updateFilePrimaryEncoding(fileResult);
        return matchesForThisLine.length - oldCount;
      } else {
        // 既存のマッチの方が品質が高いか同じ -> 新しいマッチは破棄
        return 0;
      }
    }

    // 新規行の場合: グループマップおよびリストに追加
    fileResult.lineGroups.set(lineNumber, {
      qualityScore,
      matches: matchesForThisLine
    });
    fileResult.matches.push(...matchesForThisLine);

    // ファイルの主要文字コードを最高品質マッチ群に合わせて同期・最適化
    this.updateFilePrimaryEncoding(fileResult);

    return matchesForThisLine.length;
  }

  /**
   * ファイル内の各マッチの品質スコアを集計し、最も高品質にデコードできている文字コードを primaryEncoding に同期する
   */
  private updateFilePrimaryEncoding(fileResult: FileSearchResultInternal): void {
    if (fileResult.matches.length === 0) return;

    const scoreByEnc = new Map<SupportedEncoding, number>();
    for (const m of fileResult.matches) {
      const enc = m.encoding;
      const internalMatch = m as SearchMatchInternal;
      // 文字化けしていない正常マッチのスコアを加算
      const scoreWeight = internalMatch.qualityScore && internalMatch.qualityScore > 0 ? internalMatch.qualityScore : 1;
      scoreByEnc.set(enc, (scoreByEnc.get(enc) || 0) + scoreWeight);
    }

    let bestEnc: SupportedEncoding = fileResult.primaryEncoding || 'utf-8';
    let maxScore = -Infinity;

    for (const [enc, score] of scoreByEnc.entries()) {
      if (score > maxScore) {
        maxScore = score;
        bestEnc = enc;
      }
    }

    if (bestEnc) {
      fileResult.primaryEncoding = bestEnc;
    }
  }

  /**
   * 結果マップからファイルパス順・行番号順にソートされた配列を取得する
   */
  private getSortedResults(fileResultMap: Map<string, FileSearchResultInternal>): FileSearchResult[] {
    const results = Array.from(fileResultMap.values());

    // 各ファイル内のマッチ行を行番号・列番号順にソート
    for (const file of results) {
      file.matches.sort((a, b) => {
        if (a.lineNumber !== b.lineNumber) {
          return a.lineNumber - b.lineNumber;
        }
        return a.columnNumber - b.columnNumber;
      });
    }

    // ファイル同士を「ディレクトリ階層順 ＞ ファイル名自然順」でソート (VS Code 標準準拠)
    results.sort((a, b) => {
      // 1. ディレクトリパスの比較
      if (a.dirPath !== b.dirPath) {
        const dirCompare = a.dirPath.localeCompare(b.dirPath, undefined, { numeric: true, sensitivity: 'base' });
        if (dirCompare !== 0) {
          return dirCompare;
        }
      }

      // 2. ディレクトリが同一ならファイル名で比較 (自然順・大文字小文字同一視)
      return a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' });
    });

    return results;
  }

  /**
   * 実行中のすべての検索プロセスを強制終了 (キャンセル) する
   */
  public cancel(): void {
    this.isCancelledByUser = true;
    for (const proc of this.activeProcesses) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.activeProcesses = [];
  }

  /**
   * ripgrep の起動引数配列を構築する
   */
  private buildRipgrepArgs(
    options: SearchOptions,
    workspaceFolders: string[],
    encoding: SupportedEncoding,
    targetFilePaths: string[] | null
  ): string[] {
    const args: string[] = [
      '--json',
      '--line-number',
      '--column',
      '--color=never',
      '--encoding',
      encoding
    ];

    // Windows / macOS ではファイル名の大文字・小文字を区別せず glob マッチさせる
    const globFlag = process.platform === 'win32' || process.platform === 'darwin' ? '--iglob' : '--glob';

    // 複数行検索 (パターンに改行が含まれる場合は ripgrep に --multiline を渡す)
    if (options.pattern.includes('\n') || options.pattern.includes('\r')) {
      args.push('--multiline');
    }

    // 正規表現 or 固定文字列
    if (options.isRegexp) {
      // VS Code 標準検索と同様に PCRE2 エンジンを有効化し、先読み・後読み (look-around) や後方参照に対応させる
      args.push('--pcre2');
    } else {
      args.push('--fixed-strings');
    }

    // 大文字小文字の区別
    if (options.isCaseSensitive) {
      args.push('--case-sensitive');
    } else {
      args.push('--ignore-case');
    }

    // 単語単位
    if (options.isWordMatch) {
      args.push('--word-regexp');
    }

    // 「除外設定を使用してファイルを無視」が無効な場合は .gitignore や隠しファイルの無視設定を解除
    if (options.useIgnoreFiles === false) {
      args.push('--no-ignore', '--hidden');
    }

    // ripgrep は後ろに指定された --glob が優先されるため、必ず「含める」→「設定除外」→「ユーザー除外」の順で渡す
    // 1. Files to include (glob)
    if (options.includePattern && options.includePattern.trim()) {
      const includeGlobs = this.normalizeGlobPatterns(options.includePattern, false);
      for (const pattern of includeGlobs) {
        args.push(globFlag, pattern);
      }
    }

    // 2. VS Code 設定 (search.exclude / files.exclude) から渡された除外パターン
    if (options.useIgnoreFiles !== false && options.defaultExcludePatterns && options.defaultExcludePatterns.length > 0) {
      for (const rawPattern of options.defaultExcludePatterns) {
        const globs = this.normalizeGlobPatterns(rawPattern, true);
        for (const g of globs) {
          args.push(globFlag, g);
        }
      }
    }

    // 3. Files to exclude (ユーザーが入力した除外パターン: 最優先)
    if (options.excludePattern && options.excludePattern.trim()) {
      const excludeGlobs = this.normalizeGlobPatterns(options.excludePattern, true);
      for (const pattern of excludeGlobs) {
        args.push(globFlag, pattern);
      }
    }

    // オプションと検索文字列の境界
    args.push('--');

    // 検索パターン文字列
    args.push(options.pattern);

    // 検索対象のパス (特定ファイル限定モードの場合はフィルタ済み対象ファイルパス、通常のときはワークスペースフォルダ)
    if (targetFilePaths !== null && targetFilePaths.length > 0) {
      for (const filePath of targetFilePaths) {
        args.push(filePath);
      }
    } else {
      for (const folder of workspaceFolders) {
        args.push(folder);
      }
    }

    return args;
  }

  /**
   * 「開いているエディターでのみ検索」および「変更されたファイルのみ検索 (ソース管理)」の条件から検索対象ファイル一覧を解決する
   * ripgrep は直接指定されたファイルパスに対して --glob を適用しないため、ここで包含・除外フィルタも適用する
   * @returns 対象ファイル限定時はファイルパス配列、ワークスペース全体検索時は null
   */
  private resolveTargetFilePaths(
    options: SearchOptions,
    workspaceFolders: string[],
    pathFilter: PathFilter
  ): string[] | null {
    const useOpenEditors = !!options.onlyOpenEditors;
    const useModifiedFiles = !!options.onlyModifiedFiles;

    if (!useOpenEditors && !useModifiedFiles) {
      return null;
    }

    const openPaths = options.openEditorPaths || [];
    const modifiedPaths = options.modifiedFilePaths || [];

    let candidatePaths: string[];
    if (useOpenEditors && useModifiedFiles) {
      // 両方のボタンが有効な場合は「開いているエディター」かつ「変更されたファイル」の積集合 (AND条件)
      const isWin = process.platform === 'win32';
      const modifiedSet = new Set(
        modifiedPaths.map((p) => (isWin ? path.normalize(p).toLowerCase() : path.normalize(p)))
      );
      candidatePaths = openPaths.filter((p) => {
        const norm = isWin ? path.normalize(p).toLowerCase() : path.normalize(p);
        return modifiedSet.has(norm);
      });
    } else if (useOpenEditors) {
      candidatePaths = openPaths;
    } else {
      candidatePaths = modifiedPaths;
    }

    // 含める/除外するファイル条件で対象ファイルを厳密に絞り込む
    return candidatePaths.filter((filePath) => {
      const relativePath = this.getRelativePath(filePath, workspaceFolders);
      return pathFilter.shouldInclude(relativePath);
    });
  }

  /**
   * ブレース展開 ({a,b}) 内のカンマを壊さずにカンマ区切りの glob パターン文字列を分割する
   */
  private splitGlobPatterns(input: string): string[] {
    const result: string[] = [];
    let current = '';
    let braceDepth = 0;

    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (ch === '{') {
        braceDepth++;
        current += ch;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        current += ch;
      } else if (ch === ',' && braceDepth === 0) {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          result.push(trimmed);
        }
        current = '';
      } else {
        current += ch;
      }
    }

    const last = current.trim();
    if (last.length > 0) {
      result.push(last);
    }

    return result;
  }

  /**
   * 単一のユーザー入力パターンを、ルート直下・サブディレクトリ・ファイル・フォルダに確実に一致する glob 配列へ展開する
   */
  private expandSingleGlobPattern(rawInput: string): string[] {
    let raw = rawInput.replace(/\\/g, '/').trim();
    if (!raw) {
      return [];
    }

    // 先頭の ./ を除去
    if (raw.startsWith('./')) {
      raw = raw.substring(2);
    }

    const patterns: string[] = [];
    const hasWildcard = /[*?[{]/.test(raw);

    if (!hasWildcard) {
      const isExplicitDir = raw.endsWith('/');
      const cleanName = raw.replace(/\/+$/, '');
      if (!cleanName) {
        return [];
      }

      if (isExplicitDir) {
        // 末尾スラッシュ明示 (例: logs/) -> フォルダ配下を対象
        const base = cleanName.startsWith('/') ? cleanName.substring(1) : cleanName;
        if (cleanName.startsWith('/')) {
          patterns.push(`/${base}/**`);
        } else {
          patterns.push(`${base}/**`, `**/${base}/**`);
        }
      } else if (cleanName.startsWith('.') && !cleanName.includes('/')) {
        // 拡張子またはドットファイル/ドットフォルダ (例: .log, .git)
        // *.log / **/*.log (拡張子) と .log / **/.log / .log/** / **/.log/** (ドット名自体) の両方に対応
        patterns.push(`*${cleanName}`, `**/*${cleanName}`, cleanName, `**/${cleanName}`, `${cleanName}/**`, `**/${cleanName}/**`);
      } else if (cleanName.startsWith('/')) {
        // ルート固定指定 (例: /php_error.log, /build)
        patterns.push(cleanName, `${cleanName}/**`);
      } else {
        // ファイル名またはフォルダ名指定 (例: php_error.log, src, vendor/lib)
        // ファイル自体とフォルダ配下の両方にマッチさせる
        patterns.push(cleanName, `**/${cleanName}`, `${cleanName}/**`, `**/${cleanName}/**`);
      }
    } else {
      // ワイルドカードを含むパターン (例: *.log, **/*.ts, src/*.php)
      if (raw.startsWith('/')) {
        patterns.push(raw);
      } else if (raw.startsWith('**/')) {
        const withoutDoubleStar = raw.substring(3);
        patterns.push(raw);
        if (withoutDoubleStar.length > 0) {
          patterns.push(withoutDoubleStar);
        }
      } else {
        patterns.push(raw, `**/${raw}`);
      }
    }

    return Array.from(new Set(patterns));
  }

  /**
   * VS Code 標準ライクな glob パターン正規化
   * @param input ユーザー入力文字列 (カンマ区切り)
   * @param isExclude exclude の場合は否定 glob (!) を付与
   */
  private normalizeGlobPatterns(input: string, isExclude: boolean): string[] {
    const rawPatterns = this.splitGlobPatterns(input);
    const result = new Set<string>();

    for (let raw of rawPatterns) {
      // 既に否定記号がついている場合は除去して後で統一処理
      let negated = false;
      if (raw.startsWith('!')) {
        negated = true;
        raw = raw.substring(1).trim();
      }

      const expanded = this.expandSingleGlobPattern(raw);
      for (const globPattern of expanded) {
        if (isExclude || negated) {
          result.add(`!${globPattern}`);
        } else {
          result.add(globPattern);
        }
      }
    }

    return Array.from(result);
  }

  /**
   * glob パターン文字列を正規表現へ変換する (Node.js 側での包含・除外判定用)
   */
  private globToRegExp(glob: string, caseInsensitive: boolean, matchSubtree: boolean): RegExp | null {
    try {
      let normalized = glob.replace(/\\/g, '/').trim();
      if (!normalized) {
        return null;
      }

      // 先頭 / はルート相対固定を意味するため除去
      if (normalized.startsWith('/')) {
        normalized = normalized.substring(1);
      }

      const regexBody = this.convertGlobFragmentToRegex(normalized);
      const suffix = matchSubtree ? '(?:/.*)?$' : '$';
      return new RegExp(`^${regexBody}${suffix}`, caseInsensitive ? 'i' : '');
    } catch {
      // 不正なパターンでも検索全体がクラッシュしないよう安全に無視
      return null;
    }
  }

  /**
   * glob 文字列断片を再帰的に正規表現断片へ変換する (ブレース展開・文字クラス・** に対応)
   */
  private convertGlobFragmentToRegex(fragment: string): string {
    let regex = '';
    let i = 0;

    while (i < fragment.length) {
      const ch = fragment[i];

      if (ch === '*') {
        if (fragment[i + 1] === '*') {
          if (fragment[i + 2] === '/') {
            // **/ は 0 個以上のディレクトリ階層にマッチ
            regex += '(?:.*/)?';
            i += 3;
          } else {
            // ** は任意の文字列 (パス区切り含む) にマッチ
            regex += '.*';
            i += 2;
          }
        } else {
          // * はパス区切り以外の任意の文字列にマッチ
          regex += '[^/]*';
          i += 1;
        }
      } else if (ch === '?') {
        regex += '[^/]';
        i += 1;
      } else if (ch === '{') {
        // ブレース展開 {a,b,c} を (?:a|b|c) へ変換
        const closeIndex = this.findMatchingBrace(fragment, i);
        if (closeIndex !== -1) {
          const inner = fragment.substring(i + 1, closeIndex);
          const parts = this.splitGlobPatterns(inner);
          regex += `(?:${parts.map((p) => this.convertGlobFragmentToRegex(p)).join('|')})`;
          i = closeIndex + 1;
        } else {
          regex += '\\{';
          i += 1;
        }
      } else if (ch === '[') {
        // 文字クラス [abc] / [!abc] を変換
        const closeBracket = fragment.indexOf(']', i + 1);
        if (closeBracket !== -1) {
          let charClass = fragment.substring(i + 1, closeBracket);
          if (charClass.startsWith('!')) {
            charClass = '^' + charClass.substring(1);
          }
          regex += `[${charClass}]`;
          i = closeBracket + 1;
        } else {
          regex += '\\[';
          i += 1;
        }
      } else if (/[.+^$()|\\]/.test(ch)) {
        regex += `\\${ch}`;
        i += 1;
      } else {
        regex += ch;
        i += 1;
      }
    }

    return regex;
  }

  /**
   * 対応する閉じ波括弧 '}' のインデックスを検索する
   */
  private findMatchingBrace(text: string, openIndex: number): number {
    let depth = 0;
    for (let i = openIndex; i < text.length; i++) {
      if (text[i] === '{') {
        depth++;
      } else if (text[i] === '}') {
        depth--;
        if (depth === 0) {
          return i;
        }
      }
    }
    return -1;
  }

  /**
   * 検索オプションからファイルパスの包含・除外判定フィルタを生成する
   */
  private createPathFilter(options: SearchOptions): PathFilter {
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    const includeRegexes: RegExp[] = [];
    const includeNegateRegexes: RegExp[] = [];
    const excludeRegexes: RegExp[] = [];

    // 1. 含めるファイルパターン
    if (options.includePattern && options.includePattern.trim()) {
      const normalizedIncludes = this.normalizeGlobPatterns(options.includePattern, false);
      for (const pat of normalizedIncludes) {
        if (pat.startsWith('!')) {
          const re = this.globToRegExp(pat.substring(1), caseInsensitive, true);
          if (re) includeNegateRegexes.push(re);
        } else {
          const re = this.globToRegExp(pat, caseInsensitive, false);
          if (re) includeRegexes.push(re);
        }
      }
    }

    // 2. VS Code 設定由来の既定除外パターン (useIgnoreFiles 有効時のみ)
    if (options.useIgnoreFiles !== false && options.defaultExcludePatterns && options.defaultExcludePatterns.length > 0) {
      for (const rawPattern of options.defaultExcludePatterns) {
        const normalized = this.normalizeGlobPatterns(rawPattern, true);
        for (const pat of normalized) {
          const clean = pat.startsWith('!') ? pat.substring(1) : pat;
          const re = this.globToRegExp(clean, caseInsensitive, true);
          if (re) excludeRegexes.push(re);
        }
      }
    }

    // 3. ユーザーが「除外するファイル」に入力したパターン
    if (options.excludePattern && options.excludePattern.trim()) {
      const normalizedExcludes = this.normalizeGlobPatterns(options.excludePattern, true);
      for (const pat of normalizedExcludes) {
        const clean = pat.startsWith('!') ? pat.substring(1) : pat;
        const re = this.globToRegExp(clean, caseInsensitive, true);
        if (re) excludeRegexes.push(re);
      }
    }

    const normalizeRelPath = (relPath: string): string => relPath.replace(/\\/g, '/').replace(/^\/+/, '');

    const isExcluded = (relativePath: string): boolean => {
      const target = normalizeRelPath(relativePath);
      if (excludeRegexes.some((re) => re.test(target))) {
        return true;
      }
      if (includeNegateRegexes.some((re) => re.test(target))) {
        return true;
      }
      return false;
    };

    const shouldInclude = (relativePath: string): boolean => {
      const target = normalizeRelPath(relativePath);
      if (isExcluded(target)) {
        return false;
      }
      if (includeRegexes.length > 0) {
        return includeRegexes.some((re) => re.test(target));
      }
      return true;
    };

    return { shouldInclude, isExcluded };
  }

  /**
   * ワークスペースルートに対する相対パスを算出する
   */
  private getRelativePath(filePath: string, workspaceFolders: string[]): string {
    const isWin = process.platform === 'win32';
    const normFile = isWin ? path.normalize(filePath).toLowerCase() : path.normalize(filePath);
    for (const folder of workspaceFolders) {
      const normFolder = isWin ? path.normalize(folder).toLowerCase() : path.normalize(folder);
      const folderWithSep = normFolder.endsWith(path.sep) ? normFolder : normFolder + path.sep;
      if (normFile.startsWith(folderWithSep) || normFile === normFolder) {
        const rel = path.relative(folder, filePath);
        return rel.replace(/\\/g, '/');
      }
    }
    return filePath.replace(/\\/g, '/');
  }
}

