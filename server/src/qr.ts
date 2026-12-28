import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function main(): Promise<void> {
  const url = process.argv[2];
  const htmlOutPath = process.argv[3];
  if (!url) {
    console.error('Usage: node dist/qr.js <url> [htmlOutPath]');
    process.exit(1);
  }

  if (!htmlOutPath) {
    const termQr = await QRCode.toString(url, { type: 'terminal', small: true, errorCorrectionLevel: 'L' });
    process.stdout.write(termQr + '\n');
    return;
  }

  const svg = await QRCode.toString(url, {
    type: 'svg',
    errorCorrectionLevel: 'L',
    margin: 4,
    color: {
      dark: '#000000',
      light: '#ffffff'
    }
  });

  const safeUrl = escapeHtml(url);
  const jsUrl = JSON.stringify(url).replace(/</g, '\\u003c');

  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>扫码连接双模工作台</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: #0b0f17;
        color: #e6edf7;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      .card {
        width: 100%;
        max-width: 440px;
        background: #121826;
        border: 1px solid #243047;
        border-radius: 20px;
        padding: 28px 24px;
        text-align: center;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
      }
      h1 {
        margin: 0 0 8px;
        font-size: 20px;
      }
      p {
        margin: 0 0 20px;
        font-size: 13.5px;
        color: #93a3bd;
        line-height: 1.6;
      }
      .qr-box {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: #ffffff;
        padding: 18px;
        border-radius: 16px;
        margin-bottom: 18px;
      }
      .qr-box svg {
        display: block;
        width: 300px;
        height: 300px;
      }
      .url-box {
        background: #0b0f17;
        border: 1px solid #243047;
        border-radius: 10px;
        padding: 10px 12px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12px;
        color: #cbd5e1;
        word-break: break-all;
        text-align: left;
        margin-bottom: 14px;
      }
      button {
        width: 100%;
        min-height: 44px;
        border: none;
        border-radius: 12px;
        background: linear-gradient(90deg, #10b981, #3b82f6);
        color: #ffffff;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
      }
      button:active { opacity: 0.9; }
      .tip {
        margin-top: 14px;
        font-size: 12px;
        color: #93a3bd;
        line-height: 1.5;
      }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>扫码连接双模工作台</h1>
      <p>Android 手机扫码打开 → 浏览器菜单点「添加到主屏幕」</p>
      <div class="qr-box">${svg}</div>
      <div class="url-box">${safeUrl}</div>
      <button id="copyBtn" type="button">复制连接地址</button>
      <div class="tip">只要电脑与启动器黑框保持开启，本页二维码与链接持续有效（手机息屏后会自动重连）。<br />可复制地址或截图保存到手机备用；首次打开 Serveo 若出现安全提示，点击「继续」即可。<br />关闭启动器黑框后本页链接会自动失效。</div>
    </div>
    <script>
      const targetUrl = ${jsUrl};
      const btn = document.getElementById('copyBtn');
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(targetUrl);
          btn.textContent = '已复制连接地址';
          setTimeout(() => (btn.textContent = '复制连接地址'), 1800);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = targetUrl;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          btn.textContent = '已复制连接地址';
          setTimeout(() => (btn.textContent = '复制连接地址'), 1800);
        }
      });
    </script>
  </body>
</html>
`;

  fs.mkdirSync(path.dirname(htmlOutPath), { recursive: true });
  fs.writeFileSync(htmlOutPath, html, 'utf8');
  console.log(`QR_HTML_READY=${htmlOutPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
