<script lang="ts">
  /**
   * 顶部提示栈。
   *
   * 只渲染 ui.toasts（低频、事件驱动），不做自动轮询；TTL 由 ui.toast() 自己管理。
   * 用 <button> 而不是 <div>，这样键盘 Tab + Enter 也能关闭。
   */
  import { ui } from '../lib/state/ui.svelte.ts';

  const ICON: Record<string, string> = {
    info: 'ℹ',
    ok: '✓',
    warn: '!',
    err: '×',
  };
</script>

{#if ui.toasts.length > 0}
  <div class="toasts" role="status" aria-live="polite">
    {#each ui.toasts as t (t.id)}
      <div class="toast {t.kind}">
        <button type="button" class="toast-main" title="点击关闭" onclick={() => ui.dismissToast(t.id)}>
          <span class="dot"></span>
          <span class="ico" aria-hidden="true">{ICON[t.kind] ?? '·'}</span>
          <span class="toast-text">{t.text}</span>
        </button>
        {#if t.action}
          <button
            type="button"
            class="toast-action"
            onclick={() => {
              t.action?.run();
              ui.dismissToast(t.id);
            }}
          >
            {t.action.label}
          </button>
        {/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  .ico {
    font-size: 11px;
    font-weight: 700;
    color: var(--text-mute);
    flex: none;
  }
  .toast.err .ico {
    color: var(--err);
  }
  .toast.ok .ico {
    color: var(--ok);
  }
  .toast.warn .ico {
    color: var(--warn);
  }

  /* 行动条：主区域（可关闭）+ 可选操作按钮 */
  .toast {
    padding: 0;
    gap: 0;
  }
  .toast-main {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
    padding: 8px 11px;
    text-align: left;
    color: inherit;
  }
  .toast-action {
    flex: none;
    padding: 8px 11px;
    border-left: 1px solid var(--border);
    font-size: 12px;
    font-weight: 650;
    color: var(--accent);
    white-space: nowrap;
  }
  .toast-action:hover {
    background: #1f2836;
  }
</style>
