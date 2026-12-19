#Requires -Version 5.1
<#
.SYNOPSIS
    M3U8 多线程下载器（带图形界面，支持输入链接、解析进度与超时控制、选取下载时间段）
#>

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$csharpCode = @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

public class M3u8Segment
{
    public int Index;
    public string Url;
    public double Duration;
    public double StartSec;
    public double EndSec;
}

public class M3u8ParseResult
{
    public string ResolvedUrl;
    public List<M3u8Segment> Segments;
    public double TotalDuration;
    public bool HasEncryption;
    public bool WasMasterPlaylist;
}

public class M3u8ParseProgress
{
    public int Percent;
    public string Stage;
}

public class M3u8ProgressInfo
{
    public int DoneCount;
    public int TotalCount;
    public long WrittenBytes;
    public double SpeedMBs;
    public TimeSpan Eta;
}

public class M3u8UiBridge
{
    public volatile M3u8ParseProgress LatestParseProgress;
    public volatile M3u8ProgressInfo LatestDownloadProgress;
    public ConcurrentQueue<string> Logs = new ConcurrentQueue<string>();

    public void PushLog(string msg)
    {
        Logs.Enqueue(msg);
    }

    public string[] DrainLogs()
    {
        List<string> list = new List<string>();
        string item;
        while (Logs.TryDequeue(out item))
        {
            list.Add(item);
        }
        return list.ToArray();
    }
}

public class M3u8Core
{
    private static HttpClient CreateClient(int timeoutSeconds)
    {
        ServicePointManager.DefaultConnectionLimit = 64;
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        ServicePointManager.Expect100Continue = false;

        HttpClientHandler handler = new HttpClientHandler();
        handler.AutomaticDecompression = DecompressionMethods.None;
        HttpClient client = new HttpClient(handler);
        client.Timeout = TimeSpan.FromSeconds(Math.Max(1, timeoutSeconds));
        client.DefaultRequestHeaders.Add("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");
        return client;
    }

    private static void ReportParse(M3u8UiBridge bridge, int pct, string stage)
    {
        if (bridge != null)
        {
            M3u8ParseProgress p = new M3u8ParseProgress();
            p.Percent = Math.Max(0, Math.Min(100, pct));
            p.Stage = stage;
            bridge.LatestParseProgress = p;
        }
    }

    public static async Task<M3u8ParseResult> ParsePlaylistAsync(
        string url,
        int timeoutSeconds,
        M3u8UiBridge bridge,
        CancellationToken externalCt)
    {
        int effectiveTimeout = Math.Max(1, timeoutSeconds);
        using (CancellationTokenSource timeoutCts = new CancellationTokenSource(TimeSpan.FromSeconds(effectiveTimeout)))
        using (CancellationTokenSource linkedCts = CancellationTokenSource.CreateLinkedTokenSource(externalCt, timeoutCts.Token))
        using (HttpClient client = CreateClient(effectiveTimeout))
        {
            try
            {
                return await ParseInternalAsync(client, url, false, bridge, linkedCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                if (timeoutCts.IsCancellationRequested && !externalCt.IsCancellationRequested)
                {
                    throw new TimeoutException(string.Format("解析超时（超过 {0} 秒未完成）", effectiveTimeout));
                }
                throw;
            }
        }
    }

    private static async Task<M3u8ParseResult> ParseInternalAsync(
        HttpClient client,
        string url,
        bool fromMaster,
        M3u8UiBridge bridge,
        CancellationToken ct)
    {
        string prefix = fromMaster ? "子列表：" : "";
        ReportParse(bridge, 5, prefix + "正在连接服务器...");

        string text;
        using (HttpResponseMessage resp = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false))
        {
            resp.EnsureSuccessStatusCode();
            long? contentLen = resp.Content.Headers.ContentLength;
            ReportParse(bridge, 15, prefix + "已连接，正在下载播放列表...");

            using (Stream stream = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false))
            using (MemoryStream ms = new MemoryStream())
            {
                byte[] buf = new byte[16384];
                long readTotal = 0;
                int n;
                DateTime lastRep = DateTime.MinValue;

                while ((n = await stream.ReadAsync(buf, 0, buf.Length, ct).ConfigureAwait(false)) > 0)
                {
                    ms.Write(buf, 0, n);
                    readTotal += n;

                    DateTime now = DateTime.UtcNow;
                    if ((now - lastRep).TotalMilliseconds >= 100)
                    {
                        lastRep = now;
                        if (contentLen.HasValue && contentLen.Value > 0)
                        {
                            int dlPct = 15 + (int)Math.Min(60, (60.0 * readTotal) / contentLen.Value);
                            ReportParse(bridge, dlPct, string.Format("{0}正在下载播放列表 ({1:F1} KB / {2:F1} KB)...",
                                prefix, readTotal / 1024.0, contentLen.Value / 1024.0));
                        }
                        else
                        {
                            ReportParse(bridge, 45, string.Format("{0}正在下载播放列表 ({1:F1} KB)...",
                                prefix, readTotal / 1024.0));
                        }
                    }
                }
                text = Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        ReportParse(bridge, 78, prefix + "正在解析切片信息...");

        Uri baseUri = new Uri(url);
        string[] lines = text.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);

        if (!fromMaster)
        {
            string bestVariantUrl = null;
            long bestBandwidth = -1;
            for (int i = 0; i < lines.Length; i++)
            {
                ct.ThrowIfCancellationRequested();
                string line = lines[i].Trim();
                if (line.StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase))
                {
                    long bw = 0;
                    Match m = Regex.Match(line, @"BANDWIDTH=(\d+)");
                    if (m.Success) long.TryParse(m.Groups[1].Value, out bw);

                    for (int j = i + 1; j < lines.Length; j++)
                    {
                        string nextLine = lines[j].Trim();
                        if (nextLine.Length > 0 && !nextLine.StartsWith("#"))
                        {
                            if (bw >= bestBandwidth)
                            {
                                bestBandwidth = bw;
                                bestVariantUrl = new Uri(baseUri, nextLine).AbsoluteUri;
                            }
                            i = j;
                            break;
                        }
                    }
                }
            }

            if (bestVariantUrl != null)
            {
                ReportParse(bridge, 80, "检测到主播放列表，正在解析最高画质子列表...");
                return await ParseInternalAsync(client, bestVariantUrl, true, bridge, ct).ConfigureAwait(false);
            }
        }

        List<M3u8Segment> segments = new List<M3u8Segment>();
        bool hasEncryption = false;
        double cumSec = 0.0;
        double pendingDur = 0.0;
        int idx = 0;
        int lineTotal = Math.Max(1, lines.Length);

        for (int i = 0; i < lines.Length; i++)
        {
            if (i % 1000 == 0)
            {
                ct.ThrowIfCancellationRequested();
                int parsePct = 78 + (int)Math.Min(20, (20.0 * i) / lineTotal);
                ReportParse(bridge, parsePct, string.Format("{0}正在解析切片 ({1}/{2} 行)...", prefix, i, lineTotal));
            }

            string line = lines[i].Trim();
            if (line.StartsWith("#EXT-X-KEY", StringComparison.OrdinalIgnoreCase))
            {
                if (line.IndexOf("METHOD=NONE", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    hasEncryption = true;
                }
            }
            else if (line.StartsWith("#EXTINF:", StringComparison.OrdinalIgnoreCase))
            {
                Match m = Regex.Match(line, @"^#EXTINF:([0-9]+(?:\.[0-9]+)?)");
                if (m.Success)
                {
                    double.TryParse(m.Groups[1].Value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out pendingDur);
                }
            }
            else if (line.Length > 0 && !line.StartsWith("#"))
            {
                string segUrl = new Uri(baseUri, line).AbsoluteUri;
                M3u8Segment seg = new M3u8Segment();
                seg.Index = idx++;
                seg.Url = segUrl;
                seg.Duration = pendingDur;
                seg.StartSec = cumSec;
                cumSec += pendingDur;
                seg.EndSec = cumSec;
                segments.Add(seg);
                pendingDur = 0.0;
            }
        }

        ReportParse(bridge, 100, "解析完成");

        M3u8ParseResult result = new M3u8ParseResult();
        result.ResolvedUrl = url;
        result.Segments = segments;
        result.TotalDuration = cumSec;
        result.HasEncryption = hasEncryption;
        result.WasMasterPlaylist = fromMaster;
        return result;
    }

    public static async Task DownloadRangeAsync(
        List<M3u8Segment> targetSegments,
        string outputPath,
        int concurrency,
        M3u8UiBridge bridge,
        CancellationToken externalCt)
    {
        int total = targetSegments.Count;
        if (total == 0) throw new InvalidOperationException("所选时间段内没有可下载的切片。");

        string outDir = Path.GetDirectoryName(outputPath);
        if (!string.IsNullOrEmpty(outDir) && !Directory.Exists(outDir))
        {
            Directory.CreateDirectory(outDir);
        }

        string partPath = outputPath + ".part";
        int windowSize = Math.Max(concurrency * 2, 32);

        using (HttpClient client = CreateClient(120))
        using (CancellationTokenSource linkedCts = CancellationTokenSource.CreateLinkedTokenSource(externalCt))
        using (AutoResetEvent dataReady = new AutoResetEvent(false))
        using (SemaphoreSlim windowSlots = new SemaphoreSlim(windowSize, windowSize))
        {
            ConcurrentDictionary<int, byte[]> buffer = new ConcurrentDictionary<int, byte[]>();
            int nextToDownload = -1;
            long totalBytesDownloaded = 0;
            Exception fatalError = null;
            Stopwatch sw = Stopwatch.StartNew();

            if (bridge != null)
            {
                bridge.PushLog(string.Format("开始下载：共 {0} 个切片，并发 {1} 线程", total, concurrency));
                bridge.PushLog("保存路径：" + outputPath);
            }

            Task[] workers = new Task[concurrency];
            for (int w = 0; w < concurrency; w++)
            {
                workers[w] = Task.Run(async () =>
                {
                    while (!linkedCts.IsCancellationRequested)
                    {
                        try
                        {
                            await windowSlots.WaitAsync(linkedCts.Token).ConfigureAwait(false);
                        }
                        catch (OperationCanceledException)
                        {
                            break;
                        }

                        int idx = Interlocked.Increment(ref nextToDownload);
                        if (idx >= total)
                        {
                            windowSlots.Release();
                            break;
                        }

                        string segUrl = targetSegments[idx].Url;
                        byte[] data = null;
                        Exception lastEx = null;

                        for (int attempt = 1; attempt <= 8; attempt++)
                        {
                            bool needRetry = false;
                            try
                            {
                                using (HttpResponseMessage resp = await client.GetAsync(segUrl, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token).ConfigureAwait(false))
                                {
                                    resp.EnsureSuccessStatusCode();
                                    long? expectedLen = resp.Content.Headers.ContentLength;
                                    byte[] bytes = await resp.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                                    if (expectedLen.HasValue && bytes.Length != expectedLen.Value)
                                    {
                                        throw new IOException(string.Format("切片 {0} 长度不完整 ({1}/{2})", idx + 1, bytes.Length, expectedLen.Value));
                                    }
                                    data = bytes;
                                    break;
                                }
                            }
                            catch (OperationCanceledException)
                            {
                                throw;
                            }
                            catch (Exception ex)
                            {
                                lastEx = ex;
                                needRetry = (attempt < 8);
                            }

                            if (needRetry)
                            {
                                int delayMs = Math.Min(15000, attempt * 1500);
                                await Task.Delay(delayMs, linkedCts.Token).ConfigureAwait(false);
                            }
                        }

                        if (data == null)
                        {
                            fatalError = new Exception(string.Format("切片 {0} 多次重试后仍失败：{1}", idx + 1, lastEx != null ? lastEx.Message : "未知错误"));
                            linkedCts.Cancel();
                            dataReady.Set();
                            windowSlots.Release();
                            break;
                        }

                        buffer[idx] = data;
                        Interlocked.Add(ref totalBytesDownloaded, data.Length);
                        dataReady.Set();
                    }
                });
            }

            await Task.Run(() =>
            {
                using (FileStream fs = new FileStream(partPath, FileMode.Create, FileAccess.Write, FileShare.Read, 1024 * 1024))
                {
                    int nextToWrite = 0;
                    long writtenBytes = 0;
                    DateTime lastReport = DateTime.MinValue;

                    while (nextToWrite < total)
                    {
                        if (fatalError != null || linkedCts.IsCancellationRequested)
                        {
                            break;
                        }

                        byte[] segData;
                        if (buffer.TryRemove(nextToWrite, out segData))
                        {
                            fs.Write(segData, 0, segData.Length);
                            writtenBytes += segData.Length;
                            nextToWrite++;
                            windowSlots.Release();

                            DateTime now = DateTime.UtcNow;
                            if ((now - lastReport).TotalMilliseconds >= 250 || nextToWrite == total)
                            {
                                lastReport = now;
                                double elapsedSec = Math.Max(0.1, sw.Elapsed.TotalSeconds);
                                double speedMBs = (Interlocked.Read(ref totalBytesDownloaded) / (1024.0 * 1024.0)) / elapsedSec;
                                double secPerSeg = elapsedSec / Math.Max(1, nextToWrite);
                                TimeSpan eta = TimeSpan.FromSeconds((total - nextToWrite) * secPerSeg);

                                if (bridge != null)
                                {
                                    M3u8ProgressInfo info = new M3u8ProgressInfo();
                                    info.DoneCount = nextToWrite;
                                    info.TotalCount = total;
                                    info.WrittenBytes = writtenBytes;
                                    info.SpeedMBs = speedMBs;
                                    info.Eta = eta;
                                    bridge.LatestDownloadProgress = info;
                                }
                            }
                        }
                        else
                        {
                            dataReady.WaitOne(150);
                        }
                    }
                    fs.Flush();
                }
            }).ConfigureAwait(false);

            try { await Task.WhenAll(workers).ConfigureAwait(false); } catch { }

            if (externalCt.IsCancellationRequested)
            {
                try { if (File.Exists(partPath)) File.Delete(partPath); } catch { }
                throw new OperationCanceledException();
            }

            if (fatalError != null)
            {
                throw fatalError;
            }

            if (File.Exists(outputPath))
            {
                File.Delete(outputPath);
            }
            File.Move(partPath, outputPath);

            FileInfo fi = new FileInfo(outputPath);
            if (bridge != null)
            {
                bridge.PushLog(string.Format("下载完成！文件大小：{0:F2} GB，总耗时：{1:hh\\:mm\\:ss}", fi.Length / (1024.0 * 1024.0 * 1024.0), sw.Elapsed));
            }
        }
    }
}
"@

Add-Type -TypeDefinition $csharpCode -ReferencedAssemblies @("System.Net.Http")

function Format-TimeSpanHMS([double]$seconds) {
    if ($seconds -lt 0) { $seconds = 0 }
    $ts = [TimeSpan]::FromSeconds([math]::Floor($seconds))
    $totalHours = [int][math]::Floor($ts.TotalHours)
    return ("{0:D2}:{1:D2}:{2:D2}" -f $totalHours, $ts.Minutes, $ts.Seconds)
}

function Parse-TimeHMS([string]$text) {
    $t = $text.Trim()
    if ($t -match '^(\d+):(\d{1,2}):(\d{1,2})$') {
        $h = [int]$matches[1]; $m = [int]$matches[2]; $s = [int]$matches[3]
        if ($m -lt 60 -and $s -lt 60) {
            return [double]($h * 3600 + $m * 60 + $s)
        }
    }
    elseif ($t -match '^(\d+):(\d{1,2})$') {
        $m = [int]$matches[1]; $s = [int]$matches[2]
        if ($s -lt 60) {
            return [double]($m * 60 + $s)
        }
    }
    elseif ($t -match '^\d+(\.\d+)?$') {
        return [double]$t
    }
    return $null
}

[System.Windows.Forms.Application]::EnableVisualStyles()

$font = New-Object System.Drawing.Font("Microsoft YaHei UI", 9.5)
$boldFont = New-Object System.Drawing.Font("Microsoft YaHei UI", 9.5, [System.Drawing.FontStyle]::Bold)

$form = New-Object System.Windows.Forms.Form
$form.Text = "M3U8 多线程视频下载器"
$form.Size = New-Object System.Drawing.Size(740, 560)
$form.MinimumSize = New-Object System.Drawing.Size(700, 520)
$form.StartPosition = "CenterScreen"
$form.Font = $font

# --- Row 1: M3U8 URL ---
$lblUrl = New-Object System.Windows.Forms.Label
$lblUrl.Text = "M3U8 链接："
$lblUrl.Location = New-Object System.Drawing.Point(16, 18)
$lblUrl.Size = New-Object System.Drawing.Size(90, 24)
$form.Controls.Add($lblUrl)

$txtUrl = New-Object System.Windows.Forms.TextBox
$txtUrl.Location = New-Object System.Drawing.Point(110, 15)
$txtUrl.Size = New-Object System.Drawing.Size(490, 26)
$txtUrl.Anchor = "Top, Left, Right"
$form.Controls.Add($txtUrl)

$btnParse = New-Object System.Windows.Forms.Button
$btnParse.Text = "解析链接"
$btnParse.Location = New-Object System.Drawing.Point(610, 14)
$btnParse.Size = New-Object System.Drawing.Size(96, 28)
$btnParse.Anchor = "Top, Right"
$form.Controls.Add($btnParse)

# --- Info Label ---
$lblInfo = New-Object System.Windows.Forms.Label
$lblInfo.Text = "请先粘贴 m3u8 链接并点击【解析链接】获取视频总时长与切片信息。"
$lblInfo.ForeColor = [System.Drawing.Color]::DimGray
$lblInfo.Location = New-Object System.Drawing.Point(110, 46)
$lblInfo.Size = New-Object System.Drawing.Size(596, 22)
$lblInfo.Anchor = "Top, Left, Right"
$form.Controls.Add($lblInfo)

# --- GroupBox: Time Range ---
$grpTime = New-Object System.Windows.Forms.GroupBox
$grpTime.Text = "下载时间段设置"
$grpTime.Location = New-Object System.Drawing.Point(16, 76)
$grpTime.Size = New-Object System.Drawing.Size(690, 96)
$grpTime.Anchor = "Top, Left, Right"
$form.Controls.Add($grpTime)

$chkFull = New-Object System.Windows.Forms.CheckBox
$chkFull.Text = "下载完整视频"
$chkFull.Checked = $false
$chkFull.Location = New-Object System.Drawing.Point(16, 26)
$chkFull.Size = New-Object System.Drawing.Size(120, 24)
$grpTime.Controls.Add($chkFull)

$lblStart = New-Object System.Windows.Forms.Label
$lblStart.Text = "开始时间 (时:分:秒)："
$lblStart.Location = New-Object System.Drawing.Point(150, 28)
$lblStart.Size = New-Object System.Drawing.Size(140, 22)
$grpTime.Controls.Add($lblStart)

$txtStart = New-Object System.Windows.Forms.TextBox
$txtStart.Text = ""
$txtStart.Location = New-Object System.Drawing.Point(292, 25)
$txtStart.Size = New-Object System.Drawing.Size(100, 26)
$grpTime.Controls.Add($txtStart)

$lblEnd = New-Object System.Windows.Forms.Label
$lblEnd.Text = "结束时间 (时:分:秒)："
$lblEnd.Location = New-Object System.Drawing.Point(412, 28)
$lblEnd.Size = New-Object System.Drawing.Size(140, 22)
$grpTime.Controls.Add($lblEnd)

$txtEnd = New-Object System.Windows.Forms.TextBox
$txtEnd.Text = ""
$txtEnd.Location = New-Object System.Drawing.Point(554, 25)
$txtEnd.Size = New-Object System.Drawing.Size(100, 26)
$grpTime.Controls.Add($txtEnd)

$lblRangePreview = New-Object System.Windows.Forms.Label
$lblRangePreview.Text = "解析链接后将自动填入默认起止时间（00:00:00 至视频末尾）。"
$lblRangePreview.ForeColor = [System.Drawing.Color]::DimGray
$lblRangePreview.Location = New-Object System.Drawing.Point(16, 62)
$lblRangePreview.Size = New-Object System.Drawing.Size(656, 22)
$grpTime.Controls.Add($lblRangePreview)

# --- Row: Save Path ---
$lblOut = New-Object System.Windows.Forms.Label
$lblOut.Text = "保存路径："
$lblOut.Location = New-Object System.Drawing.Point(16, 188)
$lblOut.Size = New-Object System.Drawing.Size(90, 24)
$form.Controls.Add($lblOut)

$defaultVideos = [Environment]::GetFolderPath("MyVideos")
if ([string]::IsNullOrWhiteSpace($defaultVideos)) { $defaultVideos = "C:\Users\HZ\Videos" }

$txtOut = New-Object System.Windows.Forms.TextBox
$txtOut.Text = Join-Path $defaultVideos "video.ts"
$txtOut.Location = New-Object System.Drawing.Point(110, 185)
$txtOut.Size = New-Object System.Drawing.Size(490, 26)
$txtOut.Anchor = "Top, Left, Right"
$form.Controls.Add($txtOut)

$btnBrowse = New-Object System.Windows.Forms.Button
$btnBrowse.Text = "浏览..."
$btnBrowse.Location = New-Object System.Drawing.Point(610, 184)
$btnBrowse.Size = New-Object System.Drawing.Size(96, 28)
$btnBrowse.Anchor = "Top, Right"
$form.Controls.Add($btnBrowse)

# --- Row: Threads, Timeout, Action Buttons ---
$lblThreads = New-Object System.Windows.Forms.Label
$lblThreads.Text = "并发线程："
$lblThreads.Location = New-Object System.Drawing.Point(16, 226)
$lblThreads.Size = New-Object System.Drawing.Size(76, 24)
$form.Controls.Add($lblThreads)

$numThreads = New-Object System.Windows.Forms.NumericUpDown
$numThreads.Minimum = 1
$numThreads.Maximum = 32
$numThreads.Value = 16
$numThreads.Location = New-Object System.Drawing.Point(94, 223)
$numThreads.Size = New-Object System.Drawing.Size(60, 26)
$form.Controls.Add($numThreads)

$lblTimeout = New-Object System.Windows.Forms.Label
$lblTimeout.Text = "解析超时(秒)："
$lblTimeout.Location = New-Object System.Drawing.Point(172, 226)
$lblTimeout.Size = New-Object System.Drawing.Size(102, 24)
$form.Controls.Add($lblTimeout)

$numTimeout = New-Object System.Windows.Forms.NumericUpDown
$numTimeout.Minimum = 5
$numTimeout.Maximum = 300
$numTimeout.Value = 30
$numTimeout.Location = New-Object System.Drawing.Point(276, 223)
$numTimeout.Size = New-Object System.Drawing.Size(64, 26)
$form.Controls.Add($numTimeout)

$btnStart = New-Object System.Windows.Forms.Button
$btnStart.Text = "开始下载"
$btnStart.Font = $boldFont
$btnStart.Location = New-Object System.Drawing.Point(476, 221)
$btnStart.Size = New-Object System.Drawing.Size(110, 32)
$btnStart.Anchor = "Top, Right"
$form.Controls.Add($btnStart)

$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = "取消"
$btnCancel.Enabled = $false
$btnCancel.Location = New-Object System.Drawing.Point(596, 221)
$btnCancel.Size = New-Object System.Drawing.Size(110, 32)
$btnCancel.Anchor = "Top, Right"
$form.Controls.Add($btnCancel)

# --- Progress Bar & Status ---
$progressBar = New-Object System.Windows.Forms.ProgressBar
$progressBar.Minimum = 0
$progressBar.Maximum = 1000
$progressBar.Value = 0
$progressBar.Location = New-Object System.Drawing.Point(16, 266)
$progressBar.Size = New-Object System.Drawing.Size(690, 22)
$progressBar.Anchor = "Top, Left, Right"
$form.Controls.Add($progressBar)

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Text = "就绪"
$lblStatus.Location = New-Object System.Drawing.Point(16, 294)
$lblStatus.Size = New-Object System.Drawing.Size(690, 22)
$lblStatus.Anchor = "Top, Left, Right"
$form.Controls.Add($lblStatus)

# --- Log Box ---
$txtLog = New-Object System.Windows.Forms.TextBox
$txtLog.Multiline = $true
$txtLog.ReadOnly = $true
$txtLog.ScrollBars = "Vertical"
$txtLog.BackColor = [System.Drawing.Color]::White
$txtLog.Location = New-Object System.Drawing.Point(16, 322)
$txtLog.Size = New-Object System.Drawing.Size(690, 182)
$txtLog.Anchor = "Top, Bottom, Left, Right"
$form.Controls.Add($txtLog)

# --- Script-level State (safe across WinForms event handlers in PowerShell 5.1) ---
$script:parsedResult = $null
$script:activeCts = $null
$script:isBusy = $false
$script:currentOp = ""
$script:bridge = New-Object M3u8UiBridge

$script:parseTask = $null
$script:parseSw = $null
$script:parseTimeoutSec = 30
$script:parseUrl = ""

$script:dlTask = $null
$script:dlOutPath = ""

# Single UI poll timer running on the WinForms UI thread
$script:uiTimer = New-Object System.Windows.Forms.Timer
$script:uiTimer.Interval = 150

function Append-Log([string]$msg) {
    $line = "[{0}] {1}`r`n" -f (Get-Date -Format "HH:mm:ss"), $msg
    $txtLog.AppendText($line)
}

function Flush-BridgeLogs {
    foreach ($msg in $script:bridge.DrainLogs()) {
        Append-Log $msg
    }
}

function Update-RangePreview {
    if ($null -eq $script:parsedResult) {
        $lblRangePreview.ForeColor = [System.Drawing.Color]::DimGray
        $lblRangePreview.Text = "解析链接后将自动填入默认起止时间（00:00:00 至视频末尾）。"
        return
    }

    $segs = $script:parsedResult.Segments
    if ($chkFull.Checked) {
        $lblRangePreview.ForeColor = [System.Drawing.Color]::DarkGreen
        $lblRangePreview.Text = ("将下载完整视频：共 {0} 个切片，总时长 {1}" -f $segs.Count, (Format-TimeSpanHMS $script:parsedResult.TotalDuration))
        return
    }

    if ([string]::IsNullOrWhiteSpace($txtStart.Text) -or [string]::IsNullOrWhiteSpace($txtEnd.Text)) {
        $lblRangePreview.ForeColor = [System.Drawing.Color]::DimGray
        $lblRangePreview.Text = "请输入开始时间和结束时间（格式 HH:MM:SS）。"
        return
    }

    $sSec = Parse-TimeHMS $txtStart.Text
    $eSec = Parse-TimeHMS $txtEnd.Text
    if ($null -eq $sSec -or $null -eq $eSec) {
        $lblRangePreview.ForeColor = [System.Drawing.Color]::Crimson
        $lblRangePreview.Text = "时间格式不正确，请使用 HH:MM:SS（例如 00:00:00 到 05:00:10）。"
        return
    }
    if ($eSec -le $sSec) {
        $lblRangePreview.ForeColor = [System.Drawing.Color]::Crimson
        $lblRangePreview.Text = "结束时间必须大于开始时间。"
        return
    }

    $selected = New-Object System.Collections.Generic.List[M3u8Segment]
    foreach ($seg in $segs) {
        if ($seg.EndSec -gt $sSec -and $seg.StartSec -lt $eSec) {
            $selected.Add($seg)
        }
    }

    if ($selected.Count -eq 0) {
        $lblRangePreview.ForeColor = [System.Drawing.Color]::Crimson
        $lblRangePreview.Text = "所选时间段超出视频总时长范围。"
    } else {
        $actualStart = $selected[0].StartSec
        $actualEnd = $selected[$selected.Count - 1].EndSec
        $lblRangePreview.ForeColor = [System.Drawing.Color]::DarkGreen
        $lblRangePreview.Text = ("匹配第 {0} ~ {1} 个切片（共 {2} 片），实际覆盖 {3} ~ {4}" -f ($selected[0].Index + 1), ($selected[$selected.Count - 1].Index + 1), $selected.Count, (Format-TimeSpanHMS $actualStart), (Format-TimeSpanHMS $actualEnd))
    }
}

function Set-UiBusy([bool]$busy, [string]$op) {
    $script:isBusy = $busy
    $script:currentOp = if ($busy) { $op } else { "" }
    $txtUrl.Enabled = -not $busy
    $btnParse.Enabled = -not $busy
    $chkFull.Enabled = -not $busy
    $txtStart.Enabled = (-not $busy) -and (-not $chkFull.Checked)
    $txtEnd.Enabled = (-not $busy) -and (-not $chkFull.Checked)
    $txtOut.Enabled = -not $busy
    $btnBrowse.Enabled = -not $busy
    $numThreads.Enabled = -not $busy
    $numTimeout.Enabled = -not $busy
    $btnStart.Enabled = -not $busy
    $btnCancel.Enabled = $busy
    $btnCancel.Text = if ($busy -and $op -eq "parse") { "取消解析" } elseif ($busy -and $op -eq "download") { "取消下载" } else { "取消" }
}

$script:uiTimer.Add_Tick({
    Flush-BridgeLogs

    if ($script:currentOp -eq "parse" -and $null -ne $script:parseTask) {
        $p = $script:bridge.LatestParseProgress
        $elapsed = [int][math]::Floor($script:parseSw.Elapsed.TotalSeconds)
        if ($null -ne $p) {
            $progressBar.Value = [int][math]::Min(1000, [math]::Max(0, $p.Percent * 10))
            $lblStatus.Text = ("解析进度：{0}% | {1}（已耗时 {2}s / 超时 {3}s）" -f $p.Percent, $p.Stage, $elapsed, $script:parseTimeoutSec)
        } else {
            $lblStatus.Text = ("解析进度：0% | 正在连接服务器...（已耗时 {0}s / 超时 {1}s）" -f $elapsed, $script:parseTimeoutSec)
        }

        if ($script:parseTask.IsCompleted) {
            $script:uiTimer.Stop()
            $script:parseSw.Stop()
            $task = $script:parseTask
            $script:parseTask = $null
            if ($null -ne $script:activeCts) {
                $script:activeCts.Dispose()
                $script:activeCts = $null
            }
            Set-UiBusy $false ""

            if ($task.IsCanceled) {
                $progressBar.Value = 0
                $lblInfo.ForeColor = [System.Drawing.Color]::DimGray
                $lblInfo.Text = "已取消解析。"
                $lblStatus.Text = "解析已取消"
                Append-Log "用户取消了解析。"
            }
            elseif ($task.IsFaulted) {
                $progressBar.Value = 0
                $errMsg = $task.Exception.GetBaseException().Message
                $lblInfo.ForeColor = [System.Drawing.Color]::Crimson
                $lblInfo.Text = "解析失败：" + $errMsg
                $lblStatus.Text = "解析失败"
                Append-Log ("解析失败：" + $errMsg)
            }
            else {
                $res = $task.Result
                $script:parsedResult = $res
                $durStr = Format-TimeSpanHMS $res.TotalDuration
                $progressBar.Value = 1000

                $infoText = ("解析成功：共 {0} 个切片，总时长 {1}" -f $res.Segments.Count, $durStr)
                if ($res.WasMasterPlaylist) { $infoText += "（已自动选择最高画质流）" }
                if ($res.HasEncryption) { $infoText += " [警告：检测到加密标签]" }

                $lblInfo.ForeColor = if ($res.HasEncryption) { [System.Drawing.Color]::DarkOrange } else { [System.Drawing.Color]::DarkGreen }
                $lblInfo.Text = $infoText
                $lblStatus.Text = ("解析完成（耗时 {0:F1}s），请确认时间段后点击开始下载。" -f $script:parseSw.Elapsed.TotalSeconds)
                Append-Log $infoText

                try {
                    $uri = New-Object System.Uri($script:parseUrl)
                    $leaf = [System.IO.Path]::GetFileNameWithoutExtension($uri.AbsolutePath)
                    if (-not [string]::IsNullOrWhiteSpace($leaf)) {
                        $curDir = Split-Path $txtOut.Text -Parent
                        if ([string]::IsNullOrWhiteSpace($curDir)) { $curDir = $defaultVideos }
                        $txtOut.Text = Join-Path $curDir ($leaf + ".ts")
                    }
                } catch {}

                $txtStart.Text = "00:00:00"
                $txtEnd.Text = $durStr
                Update-RangePreview
            }
        }
    }
    elseif ($script:currentOp -eq "download" -and $null -ne $script:dlTask) {
        $info = $script:bridge.LatestDownloadProgress
        if ($null -ne $info) {
            $pct = (100.0 * $info.DoneCount) / [math]::Max(1, $info.TotalCount)
            $progressBar.Value = [int][math]::Min(1000, [math]::Max(0, [math]::Round($pct * 10)))
            $gb = $info.WrittenBytes / (1024.0 * 1024.0 * 1024.0)
            $lblStatus.Text = ("下载进度：{0} / {1} ({2:F1}%) | 已写入：{3:F2} GB | 速度：{4:F1} MB/s | 预计剩余：{5:hh\:mm\:ss}" -f $info.DoneCount, $info.TotalCount, $pct, $gb, $info.SpeedMBs, $info.Eta)
        }

        if ($script:dlTask.IsCompleted) {
            $script:uiTimer.Stop()
            Flush-BridgeLogs
            $task = $script:dlTask
            $script:dlTask = $null
            if ($null -ne $script:activeCts) {
                $script:activeCts.Dispose()
                $script:activeCts = $null
            }
            Set-UiBusy $false ""

            if ($task.IsCanceled) {
                $lblStatus.Text = "下载已取消"
                Append-Log "用户取消了下载。"
            }
            elseif ($task.IsFaulted) {
                $err = $task.Exception.GetBaseException().Message
                $lblStatus.Text = "下载失败"
                Append-Log ("错误：" + $err)
                [System.Windows.Forms.MessageBox]::Show("下载出错：`r`n" + $err, "错误", "OK", "Error") | Out-Null
            }
            else {
                $progressBar.Value = 1000
                $lblStatus.Text = "下载完成：" + $script:dlOutPath
                [System.Windows.Forms.MessageBox]::Show("视频已下载完成！`r`n" + $script:dlOutPath, "完成", "OK", "Information") | Out-Null
            }
        }
    }
})

$chkFull.Add_CheckedChanged({
    $txtStart.Enabled = (-not $script:isBusy) -and (-not $chkFull.Checked)
    $txtEnd.Enabled = (-not $script:isBusy) -and (-not $chkFull.Checked)
    Update-RangePreview
})

$txtStart.Add_TextChanged({ Update-RangePreview })
$txtEnd.Add_TextChanged({ Update-RangePreview })

$btnBrowse.Add_Click({
    $dlg = New-Object System.Windows.Forms.SaveFileDialog
    $dlg.Filter = "MPEG-TS 视频文件 (*.ts)|*.ts|所有文件 (*.*)|*.*"
    $dlg.Title = "选择视频保存位置"
    try {
        $dir = Split-Path $txtOut.Text -Parent
        if ($dir -and (Test-Path $dir)) { $dlg.InitialDirectory = $dir }
        $dlg.FileName = Split-Path $txtOut.Text -Leaf
    } catch {}
    if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $txtOut.Text = $dlg.FileName
    }
})

$btnParse.Add_Click({
    $url = $txtUrl.Text.Trim()
    if ([string]::IsNullOrWhiteSpace($url)) {
        [System.Windows.Forms.MessageBox]::Show("请先输入 m3u8 链接。", "提示", "OK", "Information") | Out-Null
        return
    }

    $script:parsedResult = $null
    $txtStart.Text = ""
    $txtEnd.Text = ""
    Update-RangePreview

    $script:parseUrl = $url
    $script:parseTimeoutSec = [int]$numTimeout.Value
    $script:bridge.LatestParseProgress = $null
    $script:activeCts = New-Object System.Threading.CancellationTokenSource
    $script:parseSw = [System.Diagnostics.Stopwatch]::StartNew()

    Set-UiBusy $true "parse"
    $progressBar.Value = 0
    $lblInfo.ForeColor = [System.Drawing.Color]::DimGray
    $lblInfo.Text = ("正在解析 m3u8 列表（超时限制：{0} 秒）..." -f $script:parseTimeoutSec)
    $lblStatus.Text = ("解析进度：0% | 正在连接服务器...（已耗时 0s / 超时 {0}s）" -f $script:parseTimeoutSec)
    Append-Log ("开始解析：" + $url + ("（超时：{0} 秒）" -f $script:parseTimeoutSec))

    $script:parseTask = [M3u8Core]::ParsePlaylistAsync($url, $script:parseTimeoutSec, $script:bridge, $script:activeCts.Token)
    $script:uiTimer.Start()
})

$btnStart.Add_Click({
    $url = $txtUrl.Text.Trim()
    $outPath = $txtOut.Text.Trim()

    if ([string]::IsNullOrWhiteSpace($url)) {
        [System.Windows.Forms.MessageBox]::Show("请先输入 m3u8 链接并解析。", "提示", "OK", "Warning") | Out-Null
        return
    }
    if ($null -eq $script:parsedResult) {
        [System.Windows.Forms.MessageBox]::Show("请先点击【解析链接】按钮加载切片列表。", "提示", "OK", "Information") | Out-Null
        return
    }
    if ([string]::IsNullOrWhiteSpace($outPath)) {
        [System.Windows.Forms.MessageBox]::Show("请指定保存路径。", "提示", "OK", "Warning") | Out-Null
        return
    }

    if ($script:parsedResult.HasEncryption) {
        $ans = [System.Windows.Forms.MessageBox]::Show("检测到该 m3u8 包含加密标签（#EXT-X-KEY），直接合并 .ts 可能无法播放。仍要继续吗？", "加密警告", "YesNo", "Warning")
        if ($ans -ne [System.Windows.Forms.DialogResult]::Yes) { return }
    }

    $targetSegs = New-Object System.Collections.Generic.List[M3u8Segment]
    if ($chkFull.Checked) {
        foreach ($seg in $script:parsedResult.Segments) { $targetSegs.Add($seg) }
    } else {
        $sSec = Parse-TimeHMS $txtStart.Text
        $eSec = Parse-TimeHMS $txtEnd.Text
        if ($null -eq $sSec -or $null -eq $eSec -or $eSec -le $sSec) {
            [System.Windows.Forms.MessageBox]::Show("请输入有效的开始时间和结束时间（格式 HH:MM:SS，且结束时间大于开始时间）。", "时间格式错误", "OK", "Warning") | Out-Null
            return
        }
        foreach ($seg in $script:parsedResult.Segments) {
            if ($seg.EndSec -gt $sSec -and $seg.StartSec -lt $eSec) {
                $targetSegs.Add($seg)
            }
        }
    }

    if ($targetSegs.Count -eq 0) {
        [System.Windows.Forms.MessageBox]::Show("所选时间段内没有可下载的切片，请检查起止时间。", "提示", "OK", "Warning") | Out-Null
        return
    }

    $script:dlOutPath = $outPath
    $script:bridge.LatestDownloadProgress = $null
    $script:activeCts = New-Object System.Threading.CancellationTokenSource

    Set-UiBusy $true "download"
    $progressBar.Value = 0
    $lblStatus.Text = "正在启动下载..."

    $script:dlTask = [M3u8Core]::DownloadRangeAsync($targetSegs, $outPath, [int]$numThreads.Value, $script:bridge, $script:activeCts.Token)
    $script:uiTimer.Start()
})

$btnCancel.Add_Click({
    if ($null -ne $script:activeCts) {
        $lblStatus.Text = if ($script:currentOp -eq "parse") { "正在取消解析..." } else { "正在取消下载..." }
        $btnCancel.Enabled = $false
        $script:activeCts.Cancel()
    }
})

$form.Add_FormClosing({
    if ($script:isBusy -and $null -ne $script:activeCts) {
        $msg = if ($script:currentOp -eq "parse") { "当前正在解析链接，确定要取消并关闭窗口吗？" } else { "当前正在下载中，确定要取消并关闭窗口吗？" }
        $res = [System.Windows.Forms.MessageBox]::Show($msg, "确认退出", "YesNo", "Question")
        if ($res -ne [System.Windows.Forms.DialogResult]::Yes) {
            $_.Cancel = $true
            return
        }
        $script:activeCts.Cancel()
    }
})

[void]$form.ShowDialog()
