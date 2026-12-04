/**
 * 复制到剪贴板。
 *
 * 为什么不用 navigator.clipboard 直连：本项目鼓励用手机的局域网 IP
 * （http://192.168.x.x:8787）访问，那里不是 secure context，
 * navigator.clipboard 为 undefined。此时回退到 execCommand('copy')。
 *
 * @returns 是否复制成功（调用方据此决定 toast 文案）
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 权限被拒 → 走回退 */
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
