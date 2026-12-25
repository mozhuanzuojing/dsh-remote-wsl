/**
 * Remote-WSL 主机工作台：真实数据的「主机」视图 + 会话头主机上下文 chip。
 *
 * 业务边界：
 *  - 这里只消费现有 explorer API（snapshot / daemon / diagnose / newSession / addWorkspace / redetect）；
 *  - 不启动发行版、不读写 WSL 文件；只读诊断明确标注，并由用户主动触发；
 *  - 停止 / 重启常驻守护必须先确认，并明确会影响多少活跃常驻会话；
 *  - 会话头 chip 只读官方 projection，不复制官方 exec-host 主机选择器。
 */
import React from 'react';
import { createPortal } from 'react-dom';
import { hostContextFromProjection, summarizeSnapshot, activeSessionCount, daemonFailureText } from './host-model.ts';
import { createWslSession } from './wsl-session.ts';

export { hostContextFromProjection, summarizeSnapshot, activeSessionCount, daemonFailureText } from './host-model.ts';

export const HC_CSS = `
.dsh-rw-hc-root{height:100%;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;container-type:inline-size;container-name:rw-hc}
.dsh-rw-hc-root--dialog{height:auto;overflow:visible;background:transparent;container-type:normal}
.dsh-rw-hc-inner{max-width:1120px;margin:0 auto;padding:26px 28px 42px}
.dsh-rw-hc-root:not(.dsh-rw-hc-root--dialog) .dsh-rw-hc-inner{padding-bottom:190px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-inner{max-width:none;padding:22px 24px 26px}
/* 工作台是唯一主入口：页内只分「主机总览 / 文件与工作区」两个分页，不再往会话标签栏加 View。 */
.dsh-rw-hc-shell{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);container-type:inline-size;container-name:rw-hc}
.dsh-rw-hc-tabbar{display:flex;align-items:center;gap:4px;padding:8px 18px 0;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);flex:none}
.dsh-rw-hc-tab{position:relative;display:inline-flex;align-items:center;height:34px;padding:0 12px;border:0;border-radius:8px 8px 0 0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:600;line-height:20px;cursor:pointer;white-space:nowrap}
.dsh-rw-hc-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-tab[aria-selected="true"]::after{content:"";position:absolute;left:10px;right:10px;bottom:-1px;height:2px;border-radius:2px;background:var(--dsw-alias-brand-primary)}
.dsh-rw-hc-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dsh-rw-hc-tabpanel{display:flex;flex-direction:column;flex:1;min-height:0}
.dsh-rw-hc-tabpanel>.dsh-rw-hc-root{flex:1;min-height:0;height:auto}
.dsh-rw-hc-tabpanel>.dsh-rw-root{flex:1;min-height:0;height:auto}
.dsh-rw-hc-top{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;margin-bottom:18px;flex-wrap:wrap}
.dsh-rw-hc-intro{min-width:0}
.dsh-rw-hc-eyebrow{display:flex;align-items:center;gap:7px;margin-bottom:5px;color:var(--dsw-alias-label-secondary);font-size:10.5px;line-height:16px;font-weight:650;letter-spacing:.11em;text-transform:uppercase}
.dsh-rw-hc-eyebrow::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary)}
.dsh-rw-hc-title{margin:0;font-size:25px;line-height:1.3;letter-spacing:-.025em;font-weight:700;color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-subtitle{margin:6px 0 0;max-width:680px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.7}
.dsh-rw-hc-top-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-rw-hc-field{display:inline-flex;align-items:center;gap:7px;height:34px;padding:0 9px 0 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap}
.dsh-rw-hc-select{appearance:none;border:0;outline:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;padding-right:4px}
.dsh-rw-hc-select option{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:600;white-space:nowrap;cursor:pointer}
.dsh-rw-hc-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-rw-hc-btn:disabled{opacity:.5;cursor:default}
.dsh-rw-hc-btn--primary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-btn--primary:hover:enabled{background:var(--dsw-alias-brand-primary);filter:brightness(1.06)}
.dsh-rw-hc-btn--danger{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-btn--danger:hover:enabled{filter:brightness(1.06)}
.dsh-rw-hc-btn--small{height:27px;padding:0 9px;border-radius:7px;font-size:11px}
.dsh-rw-hc-linkbtn{display:inline-flex;align-items:center;gap:5px;padding:2px 0;border:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:11.5px;font-weight:650;cursor:pointer;white-space:nowrap}
.dsh-rw-hc-linkbtn:hover:enabled{text-decoration:underline}
.dsh-rw-hc-linkbtn--danger{color:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-linkbtn:disabled{opacity:.45;cursor:default;text-decoration:none}
.dsh-rw-hc-iconbtn{display:inline-grid;place-items:center;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dsh-rw-hc-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-btn:focus-visible,.dsh-rw-hc-linkbtn:focus-visible,.dsh-rw-hc-iconbtn:focus-visible,.dsh-rw-hc-chip:focus-visible,.dsh-rw-hc-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-rw-hc-note{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:1.6}
.dsh-rw-hc-note[data-kind="error"]{border-color:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-note[data-kind="warn"]{border-color:var(--dsw-alias-state-warn-primary)}
.dsh-rw-hc-note[data-kind="ok"]{border-color:var(--dsw-alias-state-success-primary)}
.dsh-rw-hc-note-text{min-width:0;overflow-wrap:anywhere}
.dsh-rw-hc-note-detail{margin-top:3px;color:var(--dsw-alias-label-secondary);font-size:11px;word-break:break-word}
.dsh-rw-hc-state{display:inline-flex;align-items:center;gap:6px;height:23px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;color:var(--dsw-alias-label-primary);font-size:10.5px;font-weight:600;white-space:nowrap}
.dsh-rw-hc-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-secondary);flex:none}
.dsh-rw-hc-state[data-kind="ok"]{border-color:var(--dsw-alias-state-success-primary)}
.dsh-rw-hc-state[data-kind="ok"] .dsh-rw-hc-dot{background:var(--dsw-alias-state-success-primary)}
.dsh-rw-hc-state[data-kind="warn"]{border-color:var(--dsw-alias-state-warn-primary)}
.dsh-rw-hc-state[data-kind="warn"] .dsh-rw-hc-dot{background:var(--dsw-alias-state-warn-primary)}
.dsh-rw-hc-state[data-kind="bad"]{border-color:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-state[data-kind="bad"] .dsh-rw-hc-dot{background:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-tag{display:inline-flex;align-items:center;height:23px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:10.5px;font-weight:600;white-space:nowrap;flex:none}
.dsh-rw-hc-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.dsh-rw-hc-hero{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;margin-bottom:18px;flex-wrap:wrap}
.dsh-rw-hc-hero-main{display:flex;align-items:flex-start;gap:12px;min-width:0}
.dsh-rw-hc-hero-icon{display:grid;place-items:center;width:46px;height:46px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-brand-primary);flex:none}
.dsh-rw-hc-hero-title{margin:0 0 3px;font-size:20px;line-height:1.35;letter-spacing:-.02em;font-weight:700;overflow-wrap:anywhere}
.dsh-rw-hc-hero-meta{margin:0 0 9px;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.55;word-break:break-word}
.dsh-rw-hc-pills{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dsh-rw-hc-hero-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:6px}
.dsh-rw-hc-grid{display:grid;grid-template-columns:minmax(0,1.12fr) minmax(0,.88fr);gap:12px;align-items:start}
.dsh-rw-hc-col{display:flex;flex-direction:column;gap:12px;min-width:0}
.dsh-rw-hc-card{min-width:0;border:1px solid var(--dsw-alias-border-l1);border-radius:13px;background:var(--dsw-alias-bg-layer-1);padding:15px 16px 14px;display:flex;flex-direction:column}
.dsh-rw-hc-card--exec{background:var(--dsw-alias-bg-layer-2)}
.dsh-rw-hc-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:8px}
.dsh-rw-hc-card-title{display:flex;align-items:center;gap:7px;min-width:0;font-size:12.5px;font-weight:700}
.dsh-rw-hc-card-icon{display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);flex:none}
.dsh-rw-hc-card--exec .dsh-rw-hc-card-icon{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-brand-primary)}
.dsh-rw-hc-desc{margin:0 0 11px;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.72}
.dsh-rw-hc-kv{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;line-height:1.55}
.dsh-rw-hc-kv-label{color:var(--dsw-alias-label-secondary);flex:none}
.dsh-rw-hc-kv-value{color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;text-align:right;min-width:0;overflow-wrap:anywhere}
.dsh-rw-hc-path{display:flex;align-items:center;gap:7px;margin-top:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;line-height:1.5;overflow-wrap:anywhere;min-width:0}
.dsh-rw-hc-path span{min-width:0;overflow-wrap:anywhere}
.dsh-rw-hc-card-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:11px}
.dsh-rw-hc-sessions{margin-top:10px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:9px}
.dsh-rw-hc-sessions>summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:11.5px;font-weight:600;list-style:none;display:flex;align-items:center;gap:6px}
.dsh-rw-hc-sessions>summary::-webkit-details-marker{display:none}
.dsh-rw-hc-sessions>summary::before{content:"›";display:inline-block;width:10px;font-size:14px;line-height:1;transition:transform .15s}
.dsh-rw-hc-sessions[open]>summary::before{transform:rotate(90deg)}
.dsh-rw-hc-session-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
.dsh-rw-hc-session-row{display:flex;flex-direction:column;gap:2px;padding:8px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);font-size:10.5px;line-height:1.55;min-width:0}
.dsh-rw-hc-session-row b{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-weight:600;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dsh-rw-hc-session-row span{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-rw-hc-diag{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:12px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-diag-copy{min-width:0}
.dsh-rw-hc-diag-copy b{display:block;font-size:11.5px;font-weight:700;margin-bottom:2px}
.dsh-rw-hc-diag-copy p{margin:0;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.65}
.dsh-rw-hc-diag-box{margin-top:9px;border:1px solid var(--dsw-alias-border-l1);border-radius:11px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dsh-rw-hc-diag-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11.5px}
.dsh-rw-hc-diag-head b{font-weight:700}
.dsh-rw-hc-diag-time{margin-left:auto;color:var(--dsw-alias-label-secondary);font-size:10px}
.dsh-rw-hc-checks{display:flex;flex-direction:column}
.dsh-rw-hc-check{display:grid;grid-template-columns:20px minmax(0,1fr);gap:8px;padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px;line-height:1.65}
.dsh-rw-hc-check:last-child{border-bottom:0}
.dsh-rw-hc-check-mark{display:grid;place-items:center;width:17px;height:17px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);font-size:10px;font-weight:700;color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-check[data-status="ok"] .dsh-rw-hc-check-mark{border-color:var(--dsw-alias-state-success-primary)}
.dsh-rw-hc-check[data-status="warn"] .dsh-rw-hc-check-mark{border-color:var(--dsw-alias-state-warn-primary)}
.dsh-rw-hc-check[data-status="fail"] .dsh-rw-hc-check-mark{border-color:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-check-title{font-weight:650;color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-check-detail{margin:2px 0 0;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-rw-hc-check-remedy{margin:4px 0 0;padding-left:16px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.dsh-rw-hc-check-remedy li{overflow-wrap:anywhere}
.dsh-rw-hc-raw{margin:0;padding:10px 12px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.65;white-space:pre-wrap;word-break:break-word}
.dsh-rw-hc-updated{margin-top:12px;color:var(--dsw-alias-label-secondary);font-size:10.5px;line-height:1.5}
.dsh-rw-hc-loading,.dsh-rw-hc-errorbox{display:flex;flex-direction:column;align-items:flex-start;gap:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:13px;background:var(--dsw-alias-bg-layer-1);padding:22px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.7}
.dsh-rw-hc-errorbox{border-color:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-errorbox b{color:var(--dsw-alias-label-primary);font-weight:650}
.dsh-rw-hc-errorbox p{margin:0;overflow-wrap:anywhere}
.dsh-rw-hc-error-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-rw-hc-spinner{display:inline-block;width:13px;height:13px;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);border-radius:50%;animation:dsh-rw-hc-spin .8s linear infinite;flex:none}
@keyframes dsh-rw-hc-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.dsh-rw-hc-spinner{animation:none}}

/* 会话头主机 chip */
.dsh-rw-hc-chip{display:inline-flex;align-items:center;gap:6px;height:26px;max-width:230px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:550;line-height:16px;white-space:nowrap;cursor:pointer;flex:none;min-width:0}
.dsh-rw-hc-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-chip[data-kind="wsl"]{border-color:var(--dsw-alias-border-l2)}
.dsh-rw-hc-chip-icon{display:inline-grid;place-items:center;width:14px;height:14px;flex:none;color:var(--dsw-alias-brand-primary)}
.dsh-rw-hc-chip-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.dsh-rw-hc-chip-tail{color:var(--dsw-alias-label-secondary);opacity:.75;font-size:10px;flex:none}

/* portaled host dialog + confirmation */
.dsh-rw-hc-overlay,.dsh-rw-hc-confirm-overlay{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto;background:color-mix(in srgb,var(--dsw-alias-bg-base) 68%,transparent);backdrop-filter:blur(4px);z-index:1000}
.dsh-rw-hc-confirm-overlay{z-index:1100}
.dsh-rw-hc-modal{width:min(980px,100%);max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 24px 72px color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent);container-type:inline-size;container-name:rw-hc}
.dsh-rw-hc-dialog-shell{position:relative;display:flex;flex-direction:column;width:min(980px,100%);max-width:100%;max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);transition:width .16s cubic-bezier(.2,.8,.2,1);animation:dsh-rw-hc-pop .18s cubic-bezier(.2,.8,.2,1)}
.dsh-rw-hc-dialog-shell[data-resizing="true"]{transition:none}
.dsh-rw-hc-dialog-shell[data-resizing="true"]>.dsh-rw-hc-modal{border-color:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 45%,var(--dsw-alias-border-l2));box-shadow:0 24px 72px color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent),0 0 0 3px color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 14%,transparent)}
.dsh-rw-hc-dialog-shell[data-resizing="true"]>.dsh-rw-hc-modal{pointer-events:none}
.dsh-rw-hc-dialog-shell>.dsh-rw-hc-modal{width:100%;flex:1;min-height:0}
/* 左右边缘拖拽调宽：对齐 DSH 会话内容宽度手柄（两侧留白里的整高命中区；悬停/拖动时在指针高度显示细线；
   拖动对称伸缩：两边各走指针位移的一半总宽变化，即被拖的边 1:1 跟手、对边镜像移动） */
.dsh-rw-hc-resize{--dsh-rw-hc-handle-color:var(--dsw-alias-scrollbar-bg-l1,var(--dsw-alias-border-l2));position:absolute;top:0;bottom:0;width:22px;padding:0;border:0;background:transparent;cursor:col-resize;touch-action:none;z-index:3}
.dsh-rw-hc-resize--left{left:-22px}
.dsh-rw-hc-resize--right{right:-22px}
.dsh-rw-hc-resize::after{content:"";position:absolute;top:0;bottom:0;width:2px;border-radius:2px;background:linear-gradient(to bottom,transparent calc(var(--dsh-rw-hc-handle-y,50%) - 36px),var(--dsh-rw-hc-handle-color) calc(var(--dsh-rw-hc-handle-y,50%) - 8px),var(--dsh-rw-hc-handle-color) calc(var(--dsh-rw-hc-handle-y,50%) + 8px),transparent calc(var(--dsh-rw-hc-handle-y,50%) + 36px));opacity:0;pointer-events:none;transition:opacity .12s ease}
.dsh-rw-hc-resize--left::after{right:5px}
.dsh-rw-hc-resize--right::after{left:5px}
.dsh-rw-hc-resize:hover::after,.dsh-rw-hc-resize:focus-visible::after,.dsh-rw-hc-resize[data-active="true"]::after{opacity:1}
.dsh-rw-hc-resize[data-active="true"]{--dsh-rw-hc-handle-color:var(--dsw-alias-link,var(--dsw-alias-brand-primary))}
.dsh-rw-hc-resize:focus-visible{outline:2px solid var(--dsw-alias-link,var(--dsw-alias-brand-primary));outline-offset:-2px;border-radius:6px}
@media (prefers-reduced-motion: reduce){.dsh-rw-hc-resize::after{transition:none}}
@media (max-width:640px){.dsh-rw-hc-resize{display:none}}
.dsh-rw-hc-resize-badge{position:absolute;top:9px;left:50%;transform:translateX(-50%);z-index:6;pointer-events:none;padding:2px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-overlay));color:var(--dsw-alias-label-primary);font-size:11px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:.02em;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.08);opacity:0;transition:opacity .12s ease}
.dsh-rw-hc-resize-badge[data-show="true"]{opacity:1}
@keyframes dsh-rw-hc-fade{from{opacity:0}to{opacity:1}}
@keyframes dsh-rw-hc-pop{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}
.dsh-rw-hc-overlay{animation:dsh-rw-hc-fade .14s ease-out}
.dsh-rw-hc-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 12px 11px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.dsh-rw-hc-modal-title{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:var(--dsw-alias-label-primary);min-width:0}
.dsh-rw-hc-modal-title span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rw-hc-modal-title svg{color:var(--dsw-alias-brand-primary);flex:none}
.dsh-rw-hc-modal-body{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2,var(--dsw-alias-border-l2)) transparent}
/* 弹框专用紧凑层次：双类选择器只压过基础规则，不改容器查询里的列数/断点 */
.dsh-rw-hc-root--dialog .dsh-rw-hc-inner{padding:14px 18px 18px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-top{margin-bottom:12px;align-items:center;gap:10px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-subtitle{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.dsh-rw-hc-root--dialog .dsh-rw-hc-distrosec{margin-bottom:12px;padding:12px 14px;border-radius:var(--dsw-radius-md,12px)}
.dsh-rw-hc-root--dialog .dsh-rw-hc-distrosec-head{margin-bottom:9px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-distrogrid{grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-distrocard{padding:9px 11px;gap:5px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero{padding:14px 16px;margin-bottom:12px;gap:12px 16px;border-radius:var(--dsw-radius-md,12px)}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero-main{gap:11px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero-icon{width:38px;height:38px;border-radius:10px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero-title{font-size:17px;margin-bottom:2px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero-meta{font-size:11px;margin-bottom:7px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero-actions{gap:6px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-hero-actions>.dsh-rw-hc-btn{height:32px;padding:0 12px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-grid{gap:12px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-card{padding:14px;border-radius:var(--dsw-radius-md,12px)}
.dsh-rw-hc-root--dialog .dsh-rw-hc-updated{margin-top:10px}
.dsh-rw-hc-confirm{width:min(480px,100%);max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);border:1px solid var(--dsw-alias-border-l2);border-radius:15px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 24px 72px color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent);overflow:auto;flex:none}
.dsh-rw-hc-confirm-head{display:flex;align-items:flex-start;gap:10px;padding:17px 18px 0}
.dsh-rw-hc-confirm-icon{display:grid;place-items:center;width:30px;height:30px;border-radius:9px;border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);flex:none}
.dsh-rw-hc-confirm-head h3{margin:0 0 2px;font-size:15px;line-height:1.45;font-weight:700}
.dsh-rw-hc-confirm-head p{margin:0;color:var(--dsw-alias-label-secondary);font-size:11px}
.dsh-rw-hc-confirm-body{padding:12px 18px 2px 58px}
.dsh-rw-hc-confirm-body>p{margin:0 0 10px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.7}
.dsh-rw-hc-impact{display:flex;align-items:flex-start;gap:8px;padding:10px 11px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.65}
.dsh-rw-hc-impact svg{color:var(--dsw-alias-state-error-primary);flex:none;margin-top:2px}
.dsh-rw-hc-impact b{color:var(--dsw-alias-label-primary);font-weight:650}
.dsh-rw-hc-confirm-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:15px 18px 17px;flex-wrap:wrap}
@container rw-hc (max-width:760px){
  .dsh-rw-hc-inner{padding:20px 18px 30px}
  .dsh-rw-hc-root:not(.dsh-rw-hc-root--dialog) .dsh-rw-hc-inner{padding-bottom:180px}
  .dsh-rw-hc-grid{grid-template-columns:1fr}
  .dsh-rw-hc-title{font-size:22px}
  .dsh-rw-hc-diag{align-items:flex-start;flex-direction:column}
}

/* ===== 2026-12-24 UI/UX 改版：官方令牌 + 可见多发行版选择 + 均衡 Bento 布局 ===== */
.dsh-rw-hc-inner{max-width:1180px;padding:28px 30px 48px}
.dsh-rw-hc-root:not(.dsh-rw-hc-root--dialog) .dsh-rw-hc-inner{padding-bottom:56px}
.dsh-rw-hc-root--dialog .dsh-rw-hc-inner{padding:20px 22px 26px}
.dsh-rw-hc-shell{background:var(--dsw-alias-bg-base)}
.dsh-rw-hc-tabbar{padding:10px 24px 0;gap:6px;background:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-tab{height:36px;padding:0 14px;border-radius:var(--dsw-radius-sm,8px) var(--dsw-radius-sm,8px) 0 0;font-size:13px;transition:background-color .14s ease,color .14s ease}
.dsh-rw-hc-tab[aria-selected="true"]::after{background:var(--dsw-alias-link,var(--dsw-alias-brand-primary));height:2.5px;left:12px;right:12px}
.dsh-rw-hc-tab:focus-visible{outline:2px solid var(--dsw-alias-link,var(--dsw-alias-brand-primary));outline-offset:-2px}
.dsh-rw-hc-top{margin-bottom:20px;align-items:flex-end;gap:16px}
.dsh-rw-hc-title{font-size:24px;letter-spacing:-.025em}
.dsh-rw-hc-subtitle{font-size:12.5px;line-height:1.6;margin-top:5px}
.dsh-rw-hc-eyebrow{color:var(--dsw-alias-label-secondary);font-size:10.5px}
.dsh-rw-hc-eyebrow::before{background:var(--dsw-alias-link,var(--dsw-alias-brand-primary))}
.dsh-rw-hc-btn{height:32px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;font-weight:550;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);transition:background-color .14s ease,border-color .14s ease,color .14s ease,box-shadow .14s ease}
.dsh-rw-hc-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}
.dsh-rw-hc-btn:active:enabled{background:var(--dsw-alias-interactive-bg-active)}
.dsh-rw-hc-btn--primary,.dsh-rw-hc-btn--primary:hover:enabled{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-layer-1));border-color:transparent;font-weight:600;filter:none}
.dsh-rw-hc-btn--primary:hover:enabled{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary)))}
.dsh-rw-hc-btn--danger{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-on-color,var(--dsw-alias-bg-layer-1));border-color:transparent;filter:none}
.dsh-rw-hc-btn--danger:hover:enabled{filter:brightness(1.05)}
.dsh-rw-hc-btn--danger-outline{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,var(--dsw-alias-border-l1));background:transparent}
.dsh-rw-hc-btn--danger-outline:hover:enabled{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,var(--dsw-alias-bg-layer-1));border-color:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-btn--small{height:27px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);font-size:11.5px}
.dsh-rw-hc-btn:focus-visible,.dsh-rw-hc-linkbtn:focus-visible,.dsh-rw-hc-iconbtn:focus-visible,.dsh-rw-hc-chip:focus-visible,.dsh-rw-hc-select:focus-visible,.dsh-rw-hc-distrocard:focus-visible{outline:2px solid var(--dsw-alias-link,var(--dsw-alias-brand-primary));outline-offset:2px}
.dsh-rw-hc-iconbtn{border-radius:var(--dsw-radius-sm,8px);transition:background-color .14s ease,color .14s ease}
.dsh-rw-hc-note{align-items:center;padding:11px 14px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l1);border-left:3px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 1px 2px rgba(0,0,0,.03)}
.dsh-rw-hc-note-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;font-size:11px;font-weight:700;flex:none;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-note-main{display:flex;align-items:flex-start;gap:10px;min-width:0;flex:1}
.dsh-rw-hc-note-main>.dsh-rw-hc-note-text{flex:1}
.dsh-rw-hc-note[data-kind="info"]{border-left-color:var(--dsw-alias-link,var(--dsw-alias-brand-primary))}
.dsh-rw-hc-note[data-kind="ok"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 32%,var(--dsw-alias-border-l1));border-left-color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 6%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-note[data-kind="warn"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,var(--dsw-alias-border-l1));border-left-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 7%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-note[data-kind="error"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,var(--dsw-alias-border-l1));border-left-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-note-text{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-state{height:24px;padding:0 9px;font-size:11px;font-weight:600;border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-dot[data-kind="ok"]{background:var(--dsw-alias-state-success-primary)}
.dsh-rw-hc-dot[data-kind="warn"]{background:var(--dsw-alias-state-warn-primary)}
.dsh-rw-hc-dot[data-kind="bad"]{background:var(--dsw-alias-state-error-primary)}
.dsh-rw-hc-dot[data-kind="idle"]{background:var(--dsw-alias-state-idle-primary,var(--dsw-alias-label-secondary))}
.dsh-rw-hc-state[data-kind="ok"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,var(--dsw-alias-border-l1))}
.dsh-rw-hc-state[data-kind="warn"]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 42%,var(--dsw-alias-border-l1))}
.dsh-rw-hc-state[data-kind="bad"]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,var(--dsw-alias-border-l1))}
.dsh-rw-hc-tag{height:21px;padding:0 7px;font-size:10.5px;border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}
.dsh-rw-hc-tag--accent{color:var(--dsw-alias-link,var(--dsw-alias-brand-text));border-color:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 12%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-tag--warn{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,var(--dsw-alias-bg-layer-1))}

/* 可见发行版选择器（卡片组，替代隐蔽 select 下拉） */
.dsh-rw-hc-distrosec{margin:0 0 14px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-distrosec-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 14px;margin-bottom:11px}
.dsh-rw-hc-distrosec-title{display:flex;align-items:center;gap:8px;font-size:13px;line-height:20px;font-weight:650;color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-distrosec-title>.dsh-rw-hc-card-icon{width:26px;height:26px;border-radius:7px;color:var(--dsw-alias-link,var(--dsw-alias-brand-primary));background:var(--dsw-alias-bg-layer-2)}
.dsh-rw-hc-distrosec-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:16px}
.dsh-rw-hc-distrogrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:10px}
.dsh-rw-hc-distrocard{display:flex;flex-direction:column;align-items:stretch;gap:7px;min-width:0;padding:11px 12px;text-align:left;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,box-shadow .14s ease}
.dsh-rw-hc-distrocard:hover:enabled{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}
.dsh-rw-hc-distrocard.is-current{background:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 8%,var(--dsw-alias-bg-layer-1));border-color:var(--dsw-alias-link,var(--dsw-alias-brand-primary));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 30%,transparent)}
.dsh-rw-hc-distrocard.is-switching{border-style:dashed}
.dsh-rw-hc-distrocard:disabled{cursor:default}
.dsh-rw-hc-distrocard:disabled:not(.is-current){opacity:.62}
.dsh-rw-hc-distrocard-top{display:flex;align-items:center;gap:7px;min-width:0;width:100%}
.dsh-rw-hc-distrocard-top>.dsh-rw-hc-dot{width:8px;height:8px}
.dsh-rw-hc-distrocard-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:19px;font-weight:650;direction:ltr;unicode-bidi:isolate;text-align:left}
.dsh-rw-hc-distrocard-check{color:var(--dsw-alias-link,var(--dsw-alias-brand-primary));font-size:13px;font-weight:700;flex:none}
.dsh-rw-hc-distrocard-badges{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0;min-height:21px}
.dsh-rw-hc-distrocard-state{display:flex;align-items:center;gap:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}

/* 当前主机 Hero + 三列均衡 Bento */
.dsh-rw-hc-hero{align-items:center;padding:18px 20px;margin-bottom:14px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));box-shadow:0 1px 3px rgba(0,0,0,.03)}
.dsh-rw-hc-hero-icon{width:46px;height:46px;border-radius:12px;color:var(--dsw-alias-link,var(--dsw-alias-brand-primary));background:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 10%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 24%,var(--dsw-alias-border-l1))}
.dsh-rw-hc-hero-title{font-size:20px;font-weight:700;letter-spacing:-.015em}
.dsh-rw-hc-hero-meta{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dsh-rw-hc-hero-actions{padding-top:0}
.dsh-rw-hc-hero-actions>.dsh-rw-hc-btn{height:34px;padding:0 14px;font-size:12.5px}
.dsh-rw-hc-grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;align-items:stretch}
.dsh-rw-hc-card{border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1);padding:16px;border:1px solid var(--dsw-alias-border-l1);box-shadow:0 1px 3px rgba(0,0,0,.03);transition:border-color .15s ease}
.dsh-rw-hc-card:hover{border-color:var(--dsw-alias-border-l2)}
.dsh-rw-hc-card--exec{background:var(--dsw-alias-bg-layer-1)}
.dsh-rw-hc-card-head{align-items:center;margin-bottom:9px}
.dsh-rw-hc-card-title{font-size:13px;font-weight:650;gap:8px}
.dsh-rw-hc-card-icon{width:28px;height:28px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-card--exec .dsh-rw-hc-card-icon{color:var(--dsw-alias-link,var(--dsw-alias-brand-primary));background:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 10%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-desc{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary);margin-bottom:10px}
.dsh-rw-hc-kv{font-size:11.5px;padding:7px 0}
.dsh-rw-hc-kv-value{font-size:11px}
.dsh-rw-hc-path{border-radius:8px;padding:9px 10px;margin-top:11px;font-size:11px;background:var(--dsw-alias-bg-base)}
.dsh-rw-hc-card-actions{gap:8px;margin-top:12px}
.dsh-rw-hc-sessions{margin-top:12px;padding-top:10px}
.dsh-rw-hc-session-row{border-radius:8px;background:var(--dsw-alias-bg-base)}
.dsh-rw-hc-diag{border-radius:var(--dsw-radius-md,12px);padding:13px 16px;margin-top:14px}
.dsh-rw-hc-diag-copy b{font-size:13px}
.dsh-rw-hc-diag-box{border-radius:var(--dsw-radius-md,12px);margin-top:10px}
.dsh-rw-hc-check-mark[data-tone]{background:transparent}
.dsh-rw-hc-check[data-status="ok"] .dsh-rw-hc-check-mark{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-check[data-status="warn"] .dsh-rw-hc-check-mark{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,var(--dsw-alias-bg-layer-1))}
.dsh-rw-hc-check[data-status="fail"] .dsh-rw-hc-check-mark{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,var(--dsw-alias-bg-layer-1))}

/* 加载骨架与错误卡 */
.dsh-rw-hc-loading-wrap{display:flex;flex-direction:column;gap:14px}
.dsh-rw-hc-loading{padding:18px;border-radius:var(--dsw-radius-md,12px)}
.dsh-rw-hc-skel-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.dsh-rw-hc-skel-card{display:flex;flex-direction:column;gap:12px;padding:18px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1);animation:dsh-rw-hc-skel-pulse 1.3s ease-in-out infinite}
.dsh-rw-hc-skel-line{height:10px;border-radius:999px;background:var(--dsw-alias-interactive-bg-active)}
@keyframes dsh-rw-hc-skel-pulse{0%,100%{opacity:.55}50%{opacity:1}}
.dsh-rw-hc-errorbox{padding:20px;border-radius:var(--dsw-radius-md,12px);border:1px solid var(--dsw-alias-state-error-primary);border-left-width:4px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-error-title{display:flex;align-items:center;gap:9px;font-size:14px;color:var(--dsw-alias-label-primary)}
.dsh-rw-hc-error-title svg{color:var(--dsw-alias-state-error-primary);flex:none}
.dsh-rw-hc-chip{border-radius:999px;transition:background-color .14s ease,border-color .14s ease}
.dsh-rw-hc-chip[data-kind="wsl"]{border-color:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 28%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-link,var(--dsw-alias-brand-primary)) 5%,transparent)}

@container rw-hc (max-width:1040px){
  .dsh-rw-hc-grid{grid-template-columns:1fr 1fr}
  .dsh-rw-hc-card--exec{grid-column:1/-1}
}
@container rw-hc (max-width:760px){
  .dsh-rw-hc-inner{padding:20px 18px 34px}
  .dsh-rw-hc-root:not(.dsh-rw-hc-root--dialog) .dsh-rw-hc-inner{padding-bottom:40px}
  .dsh-rw-hc-distrogrid{grid-template-columns:repeat(auto-fill,minmax(158px,1fr))}
}
@container rw-hc (max-width:700px){
  .dsh-rw-hc-grid{grid-template-columns:1fr}
  .dsh-rw-hc-card--exec{grid-column:auto}
  .dsh-rw-hc-skel-grid{grid-template-columns:1fr}
  .dsh-rw-hc-hero{padding:15px 16px;align-items:flex-start}
  .dsh-rw-hc-hero-icon{width:38px;height:38px;border-radius:10px}
  .dsh-rw-hc-hero-title{font-size:17px}
  .dsh-rw-hc-title{font-size:20px}
  .dsh-rw-hc-distrosec{padding:12px}
}
@container rw-hc (max-width:380px){
  .dsh-rw-hc-distrogrid{grid-template-columns:1fr}
  .dsh-rw-hc-top-actions{width:100%}
  .dsh-rw-hc-hero-actions{width:100%}
  .dsh-rw-hc-hero-actions>.dsh-rw-hc-btn{flex:1}
}
@media (prefers-reduced-motion:reduce){
  .dsh-rw-hc-root *,.dsh-rw-hc-root *:before,.dsh-rw-hc-root *:after,.dsh-rw-hc-overlay,.dsh-rw-hc-dialog-shell,.dsh-rw-hc-resize-badge,.dsh-rw-hc-resize::after{transition:none!important;animation:none!important}
}
`;

const DISTRO_KEY = 'dsh-remote-wsl.distro';

function errorMessage(error: any): string {
  if (error && typeof error.message === 'string' && error.message.length > 0) return error.message;
  return String(error ?? 'unknown');
}

function formatIdle(ms: any): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '?';
  if (value < 60000) return '<1m';
  if (value < 3600000) return `${Math.floor(value / 60000)}m`;
  if (value < 86400000) return `${Math.floor(value / 3600000)}h`;
  return `${Math.floor(value / 86400000)}d`;
}

function clock(ms: any): string {
  const date = new Date(Number(ms));
  if (!Number.isFinite(date.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function stopBubble(event: any): void {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
}

function focusableIn(root: any): any[] {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  return Array.from(root.querySelectorAll(
    'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])',
  )).filter((node: any) => node.offsetParent !== null || node === document.activeElement);
}

/** 打开期间把焦点放进弹层、Tab 循环，Escape 关闭；卸载时交还给之前的焦点。 */
function useDialogFocus(open: boolean, ref: any, onClose: () => void, initialSelector: string): void {
  // 与官方 useModalLayer 同形：回调放 ref，effect 只随 open / 目标节点 / 初始焦点选择器运行。
  // 若把 onClose 放进依赖，父级每次重渲染传入新闭包都会导致焦点被重置回初始控件。
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  React.useEffect(() => {
    if (!open) return undefined;
    const previous = typeof document !== 'undefined' ? document.activeElement : null;
    const node = ref.current;
    const initial = node && typeof node.querySelector === 'function' ? node.querySelector(initialSelector) : null;
    if (initial && typeof initial.focus === 'function') initial.focus();
    const onKey = (event: any) => {
      // 叠加层按 DOM 顺序后出现（确认层、官方目录对话框）：只有持有最上层 dialog 的那层响应 Esc/Tab。
      const layers = typeof document !== 'undefined' ? document.querySelectorAll('[role="alertdialog"],[role="dialog"][aria-modal="true"]') : [];
      const topLayer = layers.length > 0 ? layers[layers.length - 1] : null;
      if (topLayer && !(ref.current && typeof ref.current.contains === 'function' && ref.current.contains(topLayer))) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusableIn(ref.current);
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (previous && typeof (previous as any).focus === 'function') (previous as any).focus();
    };
  }, [open, ref, initialSelector]);
}

function IconMonitor({ size = 16 }: { size?: number }) {
  return React.createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('rect', { x: 3, y: 4, width: 18, height: 13, rx: 2 }),
    React.createElement('path', { d: 'M8 21h8M12 17v4M7 9l2.5 2.5L7 14M12 14h4' }),
  );
}

function IconAlert({ size = 16 }: { size?: number }) {
  return React.createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'M10.3 4.8 2.9 17.2A1.8 1.8 0 0 0 4.4 20h15.2a1.8 1.8 0 0 0 1.5-2.8L13.7 4.8a2 2 0 0 0-3.4 0Z' }),
    React.createElement('path', { d: 'M12 9v4.5M12 17h.01' }),
  );
}

function IconActivity({ size = 16 }: { size?: number }) {
  return React.createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'M3 12h4l2.3-6 4.3 12 2.4-6H21' }),
  );
}

function IconLayers({ size = 16 }: { size?: number }) {
  return React.createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'm12 3 9 5-9 5-9-5z' }),
    React.createElement('path', { d: 'm3 12 9 5 9-5M3 16l9 5 9-5' }),
  );
}

function IconShield({ size = 16 }: { size?: number }) {
  return React.createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'M12 3 4.5 6v5.4c0 4.5 3 7.6 7.5 9.6 4.5-2 7.5-5.1 7.5-9.6V6z' }),
    React.createElement('path', { d: 'm8.6 12 2.3 2.3 4.5-4.6' }),
  );
}

function IconRefresh({ size = 14 }: { size?: number }) {
  return React.createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('path', { d: 'M20 7v5h-5' }),
    React.createElement('path', { d: 'M4.8 15a8.2 8.2 0 0 0 13.8 1.2L20 12M4 12l1.4-4.2A8.2 8.2 0 0 1 19.2 9' }),
  );
}

function useI18n(i18n: any): void {
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (i18n && typeof i18n.subscribe === 'function') {
      return i18n.subscribe(() => bump());
    }
    return undefined;
  }, [i18n]);
}

function useHostData(api: any) {
  const [model, setModel] = React.useState({ data: null, loading: true, error: null, updatedAt: null });
  const seqRef = React.useRef(0);
  const abortRef = React.useRef(null);
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (abortRef.current && typeof abortRef.current.abort === 'function') abortRef.current.abort();
    };
  }, []);
  const load = React.useCallback((options: any = {}) => {
    if (abortRef.current && typeof abortRef.current.abort === 'function') abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    setModel((prev: any) => ({ ...prev, loading: true, error: null }));
    return api.snapshot({ signal: controller.signal }, { refresh: options.refresh === true }).then(
      (data: any) => {
        if (!aliveRef.current || seq !== seqRef.current || controller.signal.aborted) return { ok: false, aborted: true };
        setModel({ data, loading: false, error: null, updatedAt: Date.now() });
        return { ok: true };
      },
      (error: any) => {
        if (!aliveRef.current || seq !== seqRef.current || controller.signal.aborted) return { ok: false, aborted: true };
        if (error && error.kind === 'aborted') return { ok: false, aborted: true };
        setModel((prev: any) => ({ ...prev, loading: false, error }));
        return { ok: false, error };
      },
    );
  }, [api]);
  React.useEffect(() => {
    load();
  }, [load]);
  return { model, load };
}

function StatePill({ kind, children }: { kind: string; children: any }) {
  return React.createElement('span', { className: 'dsh-rw-hc-state', 'data-kind': kind }, React.createElement('span', { className: 'dsh-rw-hc-dot' }), children);
}

function ConfirmLayer({ action, count, sessionsUnknown, busy, t, onCancel, onConfirm }: any) {
  const ref = React.useRef(null);
  useDialogFocus(true, ref, onCancel, '[data-autofocus]');
  const stopping = action === 'stop';
  const title = t(stopping ? 'hc.confirmStopTitle' : 'hc.confirmRestartTitle');
  const body = t(stopping ? 'hc.confirmStopBody' : 'hc.confirmRestartBody');
  const known = !sessionsUnknown && typeof count === 'number';
  const impact = !known
    ? t('hc.confirmImpactUnknown')
    : count === 0
      ? t('hc.confirmImpactZero')
      : t('hc.confirmImpactMany', { n: count });
  const confirmLabel = !known || count === 0
    ? t(stopping ? 'hc.confirmStopZero' : 'hc.confirmRestartZero')
    : t(stopping ? 'hc.confirmStop' : 'hc.confirmRestart', { n: count });
  return createPortal(
    React.createElement(
      'div',
      { className: 'dsh-rw-hc-confirm-overlay', onMouseDown: (e: any) => { if (e.target === e.currentTarget && !busy) onCancel(); } },
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'dsh-rw-hc-confirm-title', 'aria-describedby': 'dsh-rw-hc-confirm-desc', ref, tabIndex: -1 },
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-confirm-head' },
          React.createElement('span', { className: 'dsh-rw-hc-confirm-icon' }, React.createElement(IconAlert, { size: 15 })),
          React.createElement('div', null, React.createElement('h3', { id: 'dsh-rw-hc-confirm-title' }, title), React.createElement('p', null, t('hc.confirmScope'))),
        ),
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-confirm-body', id: 'dsh-rw-hc-confirm-desc' },
          React.createElement('p', null, body),
          React.createElement(
            'div',
            { className: 'dsh-rw-hc-impact' },
            React.createElement(IconAlert, { size: 14 }),
            React.createElement('div', null, React.createElement('b', null, impact), React.createElement('br'), t('hc.confirmImpactSafe')),
          ),
        ),
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-confirm-actions' },
          React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn', onClick: onCancel, disabled: busy, 'data-autofocus': true }, t('hc.cancel')),
          React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn dsh-rw-hc-btn--danger', onClick: onConfirm, disabled: busy }, busy ? t(stopping ? 'hc.stopping' : 'hc.restarting') : confirmLabel),
        ),
      ),
    ),
    document.body,
  );
}

/**
 * 主机工作台本体：既用于侧栏主入口的整页，也用于会话头 chip 的弹层。
 * 所有数据都从已有 explorer API 读取；动作按需执行并刷新同一份快照。
 */
function HostConsole({ ctx, api, i18n, variant, onClose, renderFactorySlot }: any) {
  useI18n(i18n);
  const t = i18n.t;
  const { model, load } = useHostData(api);
  const [busy, setBusy] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const [confirmAction, setConfirmAction] = React.useState(null);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [switchingDistro, setSwitchingDistro] = React.useState(null);
  const [diag, setDiag] = React.useState({ open: false, loading: false, data: null, error: null });
  const data = model.data;
  const s = summarizeSnapshot(data);
  const targetName = typeof s.target.distro === 'string' && s.target.distro ? s.target.distro : t('hc.unknown');
  const cwd = typeof s.target.cwd === 'string' ? s.target.cwd : '';
  const execHostHandle = typeof s.target.execHostHandle === 'string' && s.target.execHostHandle
    ? s.target.execHostHandle
    : targetName !== t('hc.unknown') ? 'wsl-' + targetName : null;
  const distroState = s.active && s.active.reachable === true ? 'ok' : s.active && s.active.reachable === false ? 'idle' : 'unknown';
  const distroLabel = distroState === 'ok' ? t('hc.reachable') : distroState === 'idle' ? t('hc.stopped') : t('hc.unknown');
  const activeCount = activeSessionCount(data);
  const sessionsUnknown = activeCount === null;
  const daemonSlot = s.daemonSlot;
  /**
   * 官方 directory.browser.dialog 的加载 effect 依赖 listDirectory 的函数身份：
   * 每次渲染都新建内联回调会让它重置目录并重新扫描（表现为选择框闪烁 / 一直「加载中」）。
   * 这里只在 api / 当前目录 / 兜底目录变化时换身份；父级无关重渲染不再触发重新加载。
   */
  const pickerBase = typeof s.target.wslHome === 'string' && s.target.wslHome ? s.target.wslHome : '/';
  const listPickerDir = React.useCallback(
    (path?: string, signal?: AbortSignal) => api.listHostDir({ path: path || cwd || pickerBase }, { signal }),
    [api, cwd, pickerBase],
  );

  const changeDistro = (name: string) => {
    if (!name || name === targetName || switchingDistro !== null || busy !== null) return;
    if (api && typeof api.setDistro === 'function') api.setDistro(name);
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(DISTRO_KEY, name); } catch (_e) { /* storage is optional */ }
    setPickerOpen(false);
    setSwitchingDistro(name);
    // 切换期间旧快照仍在屏上：用常显提示条 + aria-busy + 卡片标记说明「正在切换到谁」，落定后给明确回执。
    setNotice({ kind: 'info', text: t('hc.switchingDistro', { distro: name }) });
    Promise.resolve(load({ refresh: true })).then(
      (res: any) => {
        setSwitchingDistro(null);
        if (res && res.ok) setNotice({ kind: 'ok', text: t('hc.switchedDistro', { distro: name }) });
        else setNotice(null);
      },
      () => { setSwitchingDistro(null); setNotice(null); },
    );
  };

  const redetect = async () => {
    if (busy) return;
    setBusy('redetect');
    setNotice(null);
    try {
      const r = await api.redetect({});
      if (!r || r.ok !== true) setNotice({ kind: 'error', text: t('hc.redetectFailed', { msg: (r && r.problem) || t('hc.unknown') }) });
      await load({ refresh: true });
    } catch (error) {
      setNotice({ kind: 'error', text: t('hc.redetectFailed', { msg: errorMessage(error) }) });
    } finally {
      setBusy(null);
    }
  };

  const runDaemon = async (action: string) => {
    if (busy) return;
    setConfirmAction(null);
    setBusy(action);
    setNotice(null);
    const args: any = { action };
    if ((action === 'stop' || action === 'restart') && daemonSlot !== null) args.slot = daemonSlot;
    const successKey = action === 'ensure' ? 'hc.daemonStarted' : action === 'restart' ? 'hc.daemonRestarted' : 'hc.daemonStoppedAction';
    try {
      const result = await api.daemon(args, {});
      const failure = daemonFailureText(result);
      if (failure !== null) {
        // stop 未完成时 host 回 200 + ok:false；API 不会抛错，这里必须自己判失败，不能提示“已停止”。
        setNotice({ kind: 'error', text: t('hc.daemonFailed', { msg: failure || t('hc.unknown') }) });
        await load({ refresh: true });
        return;
      }
      const refreshed = await load({ refresh: true });
      if (refreshed && refreshed.ok === false) {
        setNotice({ kind: 'warn', text: t(successKey), detail: t('hc.refreshAfterActionFailed', { msg: errorMessage(refreshed.error) }) });
      } else {
        setNotice({ kind: 'ok', text: t(successKey) });
      }
    } catch (error) {
      setNotice({ kind: 'error', text: t('hc.daemonFailed', { msg: errorMessage(error) }) });
      await load({ refresh: true });
    } finally {
      setBusy(null);
    }
  };

  const createSession = async (overridePath?: string) => {
    if (busy) return;
    const path = typeof overridePath === 'string' && overridePath.length > 0 ? overridePath : cwd;
    if (!path) { setNotice({ kind: 'error', text: t('hc.cwdMissing') }); return; }
    setBusy('new');
    setNotice(null);
    try {
      const created = await createWslSession({ ctx, api, path });
      const id = created && typeof created.sessionId === 'string' ? created.sessionId : '';
      if (!id) throw new Error(t('hc.unknown'));
      const opened = created.opened;
      const openError = created.openError || '';
      const refreshed = await load({ refresh: true });
      const refreshDetail = refreshed && refreshed.ok === false ? t('hc.refreshAfterActionFailed', { msg: errorMessage(refreshed.error) }) : '';
      if (created.hostApplied !== true) {
        setNotice({ kind: 'error', text: t('hc.sessionHostMissing', { id }), detail: refreshDetail || undefined });
      } else if (opened) {
        setNotice({ kind: 'ok', text: t('hc.sessionOpened', { id }) });
        if (typeof onClose === 'function') onClose();
      } else {
        setNotice({ kind: 'warn', text: t('hc.sessionCreated', { id }), detail: [openError, refreshDetail].filter(Boolean).join('\n') });
      }
    } catch (error) {
      setNotice({ kind: 'error', text: t('hc.sessionCreateFailed', { msg: errorMessage(error) }) });
    } finally {
      setBusy(null);
    }
  };

  const runDiagnose = async () => {
    setDiag((prev: any) => ({ ...prev, open: true, loading: true, error: null }));
    try {
      const report = await api.diagnose({});
      setDiag({ open: true, loading: false, data: report, error: null });
    } catch (error) {
      setDiag({ open: true, loading: false, data: null, error });
    }
  };

  const dismissNotice = () => setNotice(null);
  const enterDiag = () => {
    if (diag.open) setDiag((prev: any) => ({ ...prev, open: false }));
    else runDiagnose();
  };

  const renderTopActions = () => React.createElement(
    'div',
    { className: 'dsh-rw-hc-top-actions' },
    React.createElement(
      'button',
      { type: 'button', className: 'dsh-rw-hc-btn', onClick: () => load({ refresh: true }), disabled: model.loading || busy !== null },
      React.createElement(IconRefresh, { size: 13 }),
      t(model.loading ? 'hc.refreshing' : 'hc.refresh'),
    ),
  );

  const top = variant === 'page'
    ? React.createElement(
        'div',
        { className: 'dsh-rw-hc-top' },
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-intro' },
          React.createElement('div', { className: 'dsh-rw-hc-eyebrow' }, 'REMOTE-WSL'),
          React.createElement('h1', { className: 'dsh-rw-hc-title' }, t('hc.title')),
          React.createElement('p', { className: 'dsh-rw-hc-subtitle' }, t('hc.subtitle')),
        ),
        renderTopActions(),
      )
    : React.createElement(
        'div',
        { className: 'dsh-rw-hc-top' },
        React.createElement('p', { className: 'dsh-rw-hc-subtitle', style: { margin: 0, flex: '1 1 280px' } }, t('hc.subtitle')),
        renderTopActions(),
      );

  const noticeNode = notice
    ? React.createElement(
        'div',
        { className: 'dsh-rw-hc-note', role: notice.kind === 'error' ? 'alert' : 'status', 'data-kind': notice.kind, 'aria-live': 'polite' },
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-note-main' },
          React.createElement('span', { className: 'dsh-rw-hc-note-icon', 'aria-hidden': true }, notice.kind === 'error' ? '!' : notice.kind === 'warn' ? '!' : notice.kind === 'ok' ? '✓' : 'i'),
          React.createElement(
            'div',
            { className: 'dsh-rw-hc-note-text' },
            notice.text,
            notice.detail ? React.createElement('div', { className: 'dsh-rw-hc-note-detail' }, notice.detail) : null,
          ),
        ),
        React.createElement('button', { type: 'button', className: 'dsh-rw-hc-iconbtn', onClick: dismissNotice, 'aria-label': t('hc.close') }, '×'),
      )
    : null;

  // 有旧数据时的刷新失败不能静默：保留旧快照，但明确写出失败原因与旧数据时间，并提供重试。
  const staleNode = data && model.error
    ? React.createElement(
        'div',
        { className: 'dsh-rw-hc-note', role: 'alert', 'data-kind': 'error' },
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-note-text' },
          t('hc.refreshFailed', { msg: errorMessage(model.error) }),
          model.updatedAt ? React.createElement('div', { className: 'dsh-rw-hc-note-detail' }, t('hc.staleData', { time: clock(model.updatedAt) })) : null,
        ),
        React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn dsh-rw-hc-btn--small', onClick: () => load({ refresh: true }), disabled: model.loading }, t('hc.retry')),
      )
    : null;

  let body: any;
  if (!data && model.loading) {
    body = React.createElement(
      'div',
      { className: 'dsh-rw-hc-loading-wrap' },
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-loading', role: 'status', 'aria-live': 'polite' },
        React.createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } }, React.createElement('span', { className: 'dsh-rw-hc-spinner' }), t('hc.loading')),
      ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-skel-grid', 'aria-hidden': true },
        [0, 1, 2].map((i: number) => React.createElement(
          'div',
          { key: 'skel:' + i, className: 'dsh-rw-hc-skel-card' },
          React.createElement('span', { className: 'dsh-rw-hc-skel-line', style: { width: '52%' } }),
          React.createElement('span', { className: 'dsh-rw-hc-skel-line', style: { width: '88%' } }),
          React.createElement('span', { className: 'dsh-rw-hc-skel-line', style: { width: '72%' } }),
          React.createElement('span', { className: 'dsh-rw-hc-skel-line', style: { width: '80%' } }),
        )),
      ),
    );
  } else if (!data && model.error) {
    body = React.createElement(
      'div',
      { className: 'dsh-rw-hc-errorbox', role: 'alert' },
      React.createElement('div', { className: 'dsh-rw-hc-error-title' }, React.createElement(IconAlert, { size: 17 }), React.createElement('b', null, t('hc.loadError', { msg: '' }))),
      React.createElement('p', null, errorMessage(model.error)),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-error-actions' },
        React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn dsh-rw-hc-btn--primary', onClick: () => load({ refresh: true }), disabled: busy !== null }, t('hc.retry')),
        React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn', onClick: redetect, disabled: busy !== null }, busy === 'redetect' ? t('hc.redetecting') : t('hc.redetect')),
      ),
    );
  } else if (!data) {
    body = React.createElement('div', { className: 'dsh-rw-hc-loading' }, t('hc.noData'));
  } else {
    const execCard = React.createElement(
      'article',
      { className: 'dsh-rw-hc-card dsh-rw-hc-card--exec', 'aria-label': t('hc.execHost') },
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-card-head' },
        React.createElement('div', { className: 'dsh-rw-hc-card-title' }, React.createElement('span', { className: 'dsh-rw-hc-card-icon' }, React.createElement(IconMonitor, { size: 14 })), t('hc.execHost')),
        React.createElement('span', { className: 'dsh-rw-hc-tag' }, t('hc.execHostPill')),
      ),
      React.createElement('p', { className: 'dsh-rw-hc-desc' }, t('hc.execHostDesc')),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-kv' },
        React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.hostHandle')),
        React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, execHostHandle || t('hc.unknown')),
      ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-kv' },
        React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.distroState')),
        React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, distroLabel),
      ),
      React.createElement('div', { className: 'dsh-rw-hc-path' }, React.createElement(IconMonitor, { size: 13 }), React.createElement('span', null, cwd || t('hc.cwdMissing'))),
      React.createElement('p', { className: 'dsh-rw-hc-desc', style: { margin: '11px 0 0' } }, t('hc.execHostNote')),
    );

    const sessionsNode = s.sessions.length > 0
      ? React.createElement(
          'details',
          { className: 'dsh-rw-hc-sessions' },
          React.createElement('summary', null, t('hc.sessionDetails') + ' · ' + s.sessions.length),
          React.createElement(
            'div',
            { className: 'dsh-rw-hc-session-list' },
            s.sessions.map((row: any, index: number) => React.createElement(
              'div',
              { className: 'dsh-rw-hc-session-row', key: row.key || row.sessionId || index },
              React.createElement('b', null, String(row.key || row.sessionId || '?')),
              row.cwd ? React.createElement('span', null, t('hc.sessionCwd') + ': ' + String(row.cwd)) : null,
              React.createElement('span', null, t('hc.sessionMeta', { turns: Number(row.turns) || 0, idle: formatIdle(row.idleForMs) })),
            )),
          ),
        )
      : null;

    const daemonPillKind = s.daemonRunning === true ? 'ok' : s.daemonRunning === false ? 'warn' : 'unknown';
    const daemonPillText = t(s.daemonRunning === true ? 'hc.daemonRunning' : s.daemonRunning === false ? 'hc.daemonStopped' : 'hc.daemonUnknown');
    const daemonDesc = t(s.daemonRunning === true ? 'hc.daemonDescOn' : s.daemonRunning === false ? 'hc.daemonDescOff' : 'hc.daemonDescUnknown');
    const daemonActions = s.daemonRunning === false
      ? React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn dsh-rw-hc-btn--primary', onClick: () => runDaemon('ensure'), disabled: busy !== null }, busy === 'ensure' ? t('hc.starting') : t('hc.startDaemon'))
      : s.daemonRunning === true
        ? React.createElement(React.Fragment, null,
            React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn', onClick: () => setConfirmAction('restart'), disabled: busy !== null }, busy === 'restart' ? t('hc.restarting') : t('hc.restart')),
            React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn dsh-rw-hc-btn--danger-outline', onClick: () => setConfirmAction('stop'), disabled: busy !== null }, busy === 'stop' ? t('hc.stopping') : t('hc.stop')),
          )
        : null;
    const daemonCard = React.createElement(
      'article',
      { className: 'dsh-rw-hc-card', 'aria-label': t('hc.daemon') },
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-card-head' },
        React.createElement('div', { className: 'dsh-rw-hc-card-title' }, React.createElement('span', { className: 'dsh-rw-hc-card-icon' }, React.createElement(IconLayers, { size: 14 })), t('hc.daemon')),
        React.createElement(StatePill, { kind: daemonPillKind }, daemonPillText),
      ),
      React.createElement('p', { className: 'dsh-rw-hc-desc' }, daemonDesc),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-kv' },
        React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.slot')),
        React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, daemonSlot === null ? '—' : String(daemonSlot)),
      ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-kv' },
        React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.pid')),
        React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, s.daemon && s.daemon.pid != null ? String(s.daemon.pid) : '—'),
      ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-kv' },
        React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.activeSessions')),
        React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, sessionsUnknown ? '—' : t('hc.sessionsCount', { n: activeCount })),
      ),
      s.daemon && (s.daemon.orphans > 0 || s.daemon.orphansVerified === false)
        ? React.createElement(
            'div',
            { className: 'dsh-rw-hc-kv' },
            React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.orphans')),
            React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, s.daemon.orphansVerified === false ? t('hc.orphansUnverified') : String(s.daemon.orphans)),
          )
        : null,
      daemonActions ? React.createElement('div', { className: 'dsh-rw-hc-card-actions' }, daemonActions) : null,
      sessionsNode,
    );

    const proxyState = s.proxy && s.proxy.reachable === true ? 'ok' : s.proxy && s.proxy.reachable === false ? 'idle' : 'unknown';
    const proxyLabel = proxyState === 'ok' ? t('hc.proxyReachable') : proxyState === 'idle' ? t('hc.proxyDirect') : t('hc.proxyUnknown');
    const showDriftVersions = s.driftState === 'drifted' || Boolean(s.drift && (s.drift.desktop || s.drift.pin));
    const driftKnown = s.driftState !== 'unknown';
    const envCard = React.createElement(
      'article',
      { className: 'dsh-rw-hc-card', 'aria-label': t('hc.env') },
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-card-head' },
        React.createElement('div', { className: 'dsh-rw-hc-card-title' }, React.createElement('span', { className: 'dsh-rw-hc-card-icon' }, React.createElement(IconShield, { size: 14 })), t('hc.env')),
        React.createElement(
          StatePill,
          { kind: s.driftState === 'drifted' ? 'warn' : s.driftState === 'aligned' ? 'ok' : 'unknown' },
          t(s.driftState === 'drifted' ? 'hc.envDrift' : s.driftState === 'aligned' ? 'hc.envAligned' : 'hc.unknown'),
        ),
      ),
      React.createElement('p', { className: 'dsh-rw-hc-desc' }, t('hc.envDesc')),
      showDriftVersions
        ? React.createElement(React.Fragment, null,
            React.createElement(
              'div',
              { className: 'dsh-rw-hc-kv' },
              React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.desktopVersion')),
              React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, s.drift && s.drift.desktop ? String(s.drift.desktop) : '—'),
            ),
            React.createElement(
              'div',
              { className: 'dsh-rw-hc-kv' },
              React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.pinnedVersion')),
              React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, s.drift && s.drift.pin ? String(s.drift.pin) : '—'),
            ),
          )
        : driftKnown
          ? null
          : React.createElement(
              'div',
              { className: 'dsh-rw-hc-kv' },
              React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.desktopVersion')),
              React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, '—'),
            ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-kv' },
        React.createElement('span', { className: 'dsh-rw-hc-kv-label' }, t('hc.proxy')),
        React.createElement('span', { className: 'dsh-rw-hc-kv-value' }, (s.proxy && (s.proxy.host || s.proxy.port) ? String(s.proxy.host || '') + ':' + String(s.proxy.port || '') + ' · ' : '') + proxyLabel),
      ),
    );

    const diagVerdict = diag.data && typeof diag.data.verdict === 'string' ? diag.data.verdict : '';
    const diagVerdictInfo = diagVerdict === 'ready'
      ? { kind: 'ok', key: 'hc.verdictReady' }
      : diagVerdict === 'degraded'
        ? { kind: 'warn', key: 'hc.verdictDegraded' }
        : diagVerdict === 'blocked'
          ? { kind: 'bad', key: 'hc.verdictBlocked' }
          : { kind: 'unknown', key: 'hc.verdictUnknown' };
    const diagNode = diag.open
      ? React.createElement(
          'div',
          { className: 'dsh-rw-hc-diag-box', role: 'region', 'aria-label': t('hc.diag') },
          React.createElement(
            'div',
            { className: 'dsh-rw-hc-diag-head' },
            React.createElement('b', null, t('hc.diag')),
            diag.loading
              ? React.createElement('span', null, t('hc.diagRunning'))
              : diag.error
                ? React.createElement('span', { role: 'alert' }, t('hc.diagFailed', { msg: errorMessage(diag.error) }))
                : diag.data
                  ? React.createElement(StatePill, { kind: diagVerdictInfo.kind }, t(diagVerdictInfo.key))
                  : null,
            diag.data && diag.data.generatedAt
              ? React.createElement('span', { className: 'dsh-rw-hc-diag-time' }, t('hc.diagGenerated', { time: clock(Date.parse(diag.data.generatedAt)) }))
              : null,
          ),
          diag.loading
            ? null
            : diag.error
              ? null
              : diag.data
                ? React.createElement(
                    React.Fragment,
                    null,
                    React.createElement(
                      'div',
                      { className: 'dsh-rw-hc-checks' },
                      (Array.isArray(diag.data.checks) ? diag.data.checks : []).map((row: any, index: number) => {
                        const status = row && (row.status === 'ok' || row.status === 'warn' || row.status === 'fail') ? row.status : 'skip';
                        const statusKey = status === 'ok' ? 'hc.checkOk' : status === 'warn' ? 'hc.checkWarn' : status === 'fail' ? 'hc.checkFail' : 'hc.checkSkip';
                        return React.createElement(
                          'div',
                          { className: 'dsh-rw-hc-check', key: row.id || index, 'data-status': status, role: 'group' },
                          React.createElement('span', { className: 'dsh-rw-hc-check-mark', 'aria-hidden': true }, status === 'ok' ? '✓' : status === 'fail' ? '×' : status === 'warn' ? '!' : '·'),
                          React.createElement(
                            'div',
                            null,
                            React.createElement('div', { className: 'dsh-rw-hc-check-title' }, React.createElement('span', { className: 'dsh-rw-hc-sr' }, t(statusKey) + ': '), String(row.title || row.id || '')),
                            row.detail ? React.createElement('p', { className: 'dsh-rw-hc-check-detail' }, String(row.detail)) : null,
                            Array.isArray(row.remedy) && row.remedy.length > 0
                              ? React.createElement(
                                  'div',
                                  null,
                                  React.createElement('div', { className: 'dsh-rw-hc-check-detail', style: { marginTop: '4px' } }, t('hc.diagRemedy')),
                                  React.createElement('ul', { className: 'dsh-rw-hc-check-remedy' }, row.remedy.map((item: any, i: number) => React.createElement('li', { key: i }, String(item)))),
                                )
                              : null,
                          ),
                        );
                      }),
                    ),
                    diag.data.text ? React.createElement('details', null, React.createElement('summary', { className: 'dsh-rw-hc-session-row', style: { margin: '9px 12px', cursor: 'pointer' } }, t('hc.diagRaw')), React.createElement('pre', { className: 'dsh-rw-hc-raw' }, String(diag.data.text))) : null,
                  )
                : null,
        )
      : null;

    const heroMeta = Array.from(new Set([
      s.active && s.active.version != null && s.active.version !== '' ? 'WSL ' + s.active.version : '',
      s.target.wslHome ? String(s.target.wslHome) : '',
      cwd,
    ].filter(Boolean))).join(' · ');
    const heroDaemonKind = s.daemonRunning === true ? 'ok' : s.daemonRunning === false ? 'warn' : 'unknown';
    const heroDaemonText = t(s.daemonRunning === true ? 'hc.daemonRunning' : s.daemonRunning === false ? 'hc.daemonStopped' : 'hc.daemonUnknown');
    const distroStrip = Array.isArray(s.distros) && s.distros.length > 0
      ? React.createElement(
          'section',
          { className: 'dsh-rw-hc-distrosec', 'aria-label': t('hc.distrosTitle') },
          React.createElement(
            'div',
            { className: 'dsh-rw-hc-distrosec-head' },
            React.createElement(
              'div',
              { className: 'dsh-rw-hc-distrosec-title' },
              React.createElement('span', { className: 'dsh-rw-hc-card-icon', 'aria-hidden': true }, React.createElement(IconLayers, { size: 15 })),
              t('hc.distrosTitle'),
              React.createElement('span', { className: 'dsh-rw-hc-tag' }, String(s.distros.length)),
            ),
            React.createElement('p', { className: 'dsh-rw-hc-distrosec-hint' }, switchingDistro ? t('hc.switchingDistro', { distro: switchingDistro }) : t('hc.distrosHint')),
          ),
          React.createElement(
            'div',
            { className: 'dsh-rw-hc-distrogrid', role: 'group', 'aria-label': t('hc.targetDistro'), 'aria-busy': switchingDistro !== null },
            s.distros.map((row: any) => {
              const name = String(row.name || '');
              const current = name === targetName;
              const isSwitchingRow = switchingDistro === name;
              const wsl1 = row.version === 1;
              const reachableRow = row.reachable === true;
              return React.createElement(
                'button',
                {
                  key: 'distro:' + name,
                  type: 'button',
                  className: 'dsh-rw-hc-distrocard' + (current ? ' is-current' : '') + (isSwitchingRow ? ' is-switching' : ''),
                  'aria-pressed': current,
                  disabled: wsl1 || switchingDistro !== null || busy !== null || name === '',
                  'aria-label': t(current ? 'targets.currentAria' : 'targets.switchAria', { distro: name }),
                  title: wsl1 ? t('targets.wsl1Only') : current ? t('targets.currentTitle') : t('targets.switchTitle', { distro: name }),
                  onClick: () => changeDistro(name),
                },
                React.createElement(
                  'span',
                  { className: 'dsh-rw-hc-distrocard-top' },
                  React.createElement('span', { className: 'dsh-rw-hc-dot', 'data-kind': reachableRow ? 'ok' : 'idle', 'aria-hidden': true }),
                  React.createElement('span', { className: 'dsh-rw-hc-distrocard-name', dir: 'ltr' }, name),
                  current ? React.createElement('span', { className: 'dsh-rw-hc-distrocard-check', 'aria-hidden': true }, '✓') : null,
                ),
                React.createElement(
                  'span',
                  { className: 'dsh-rw-hc-distrocard-badges' },
                  row.version === 1 || row.version === 2 ? React.createElement('span', { className: 'dsh-rw-hc-tag' }, t('targets.wslVersion', { version: row.version })) : null,
                  wsl1 ? React.createElement('span', { className: 'dsh-rw-hc-tag dsh-rw-hc-tag--warn' }, t('targets.wsl1Only')) : null,
                  row.default === true ? React.createElement('span', { className: 'dsh-rw-hc-tag' }, t('hc.defaultDistro')) : null,
                  current ? React.createElement('span', { className: 'dsh-rw-hc-tag dsh-rw-hc-tag--accent' }, t('targets.current')) : null,
                ),
                React.createElement(
                  'span',
                  { className: 'dsh-rw-hc-distrocard-state' },
                  isSwitchingRow ? React.createElement('span', { className: 'dsh-rw-hc-spinner', 'aria-hidden': true }) : null,
                  isSwitchingRow ? t('targets.switching') : reachableRow ? t('hc.reachable') : t('hc.stopped'),
                ),
              );
            }),
          ),
        )
      : null;
    body = React.createElement(
      React.Fragment,
      null,
      distroStrip,
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-hero' },
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-hero-main' },
          React.createElement('span', { className: 'dsh-rw-hc-hero-icon' }, React.createElement(IconMonitor, { size: 23 })),
          React.createElement(
            'div',
            null,
            React.createElement('h2', { className: 'dsh-rw-hc-hero-title' }, targetName === t('hc.unknown') ? t('hc.unknown') : 'WSL · ' + targetName),
            heroMeta ? React.createElement('p', { className: 'dsh-rw-hc-hero-meta' }, heroMeta) : null,
            React.createElement(
              'div',
              { className: 'dsh-rw-hc-pills' },
              React.createElement(StatePill, { kind: distroState === 'idle' ? 'warn' : distroState }, t('hc.distroState') + ': ' + distroLabel),
              React.createElement(StatePill, { kind: heroDaemonKind }, t('kpi.daemon') + ': ' + heroDaemonText),
              s.driftState === 'drifted' ? React.createElement(StatePill, { kind: 'warn' }, t('hc.envDrift')) : null,
            ),
          ),
        ),
        React.createElement(
          'div',
          { className: 'dsh-rw-hc-hero-actions' },
          React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn dsh-rw-hc-btn--primary', onClick: () => createSession(), disabled: busy !== null || !cwd }, busy === 'new' ? t('hc.creatingSession') : t('hc.newSession')),
          React.createElement('button', {
            type: 'button',
            className: 'dsh-rw-hc-btn',
            onClick: () => {
              if (typeof renderFactorySlot !== 'function') {
                setNotice({ kind: 'error', text: t('hc.pickDirUnavailable') });
                return;
              }
              setPickerOpen(true);
            },
            disabled: busy !== null || !cwd,
          }, t('hc.pickDir')),
        ),
      ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-grid' },
        execCard,
        daemonCard,
        envCard,
      ),
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-diag' },
        React.createElement('div', { className: 'dsh-rw-hc-diag-copy' }, React.createElement('b', null, t('hc.diag')), React.createElement('p', null, t('hc.diagDesc'))),
        React.createElement('button', { type: 'button', className: 'dsh-rw-hc-btn', onClick: enterDiag, disabled: diag.loading }, React.createElement(IconActivity, { size: 13 }), diag.loading ? t('hc.diagRunning') : diag.open ? t('hc.diagHide') : t('hc.diagRun')),
      ),
      diagNode,
      model.updatedAt ? React.createElement('div', { className: 'dsh-rw-hc-updated' }, t('hc.updated', { time: clock(model.updatedAt) })) : null,
    );
  }

  const confirmNode = confirmAction
    ? React.createElement(ConfirmLayer, {
        action: confirmAction,
        count: activeCount,
        sessionsUnknown,
        busy: busy === confirmAction,
        t,
        onCancel: () => { if (!busy) setConfirmAction(null); },
        onConfirm: () => runDaemon(confirmAction),
      })
    : null;
  const pickerNode = pickerOpen && data && typeof renderFactorySlot === 'function'
    ? renderFactorySlot('directory.browser.dialog', {
        open: true,
        busy: busy === 'new',
        listDirectory: listPickerDir,
        onOpen: (path: string) => { setPickerOpen(false); createSession(path); },
        onClose: () => { if (busy !== 'new') setPickerOpen(false); },
      }, {
        fallback: React.createElement('div', { className: 'dsh-rw-hc-errorbox', role: 'alert' }, t('hc.pickDirUnavailable')),
      })
    : null;

  return React.createElement(
    'section',
    { className: 'dsh-rw-hc-root' + (variant === 'dialog' ? ' dsh-rw-hc-root--dialog' : ''), 'data-dsh-remote-wsl': variant === 'dialog' ? 'host-dialog' : 'host-center', 'aria-label': t('hc.title'), 'aria-busy': switchingDistro !== null || undefined },
    React.createElement('div', { className: 'dsh-rw-hc-inner' }, top, noticeNode, staleNode, body, confirmNode, pickerNode),
  );
}

/**
 * 创建唯一的主机工作台组件与会话头 chip 组件。
 * 工作台是插件唯一主入口（侧栏 Remote-WSL）：页内分页承载主机总览与旧资源管理器能力，
 * 会话顶部只注册一个统一的 WSL 标签（原来并列的「WSL 主机 / WSL 资源管理器」两个标签合并）。
 * @param ctx client 插件上下文（用于新建会话后打开会话）
 * @param api 现有 explorer API 实例
 * @param i18n 现有插件 i18n 实例
 * @param panels 可选的分页组件（{ Explorer }：旧资源管理器的文件/工作区面板）
 */
export function createHostSurfaces(ctx: any, api: any, i18n: any, panels?: { Explorer?: any }) {
  const Explorer = panels && typeof panels.Explorer === 'function' ? panels.Explorer : null;

  function HostCenter(props: any) {
    useI18n(i18n);
    const t = i18n.t;
    const [tab, setTab] = React.useState('host');
    const renderFactorySlot = props && props.renderFactorySlot;
    if (Explorer === null) {
      return React.createElement(HostConsole, { ctx, api, i18n, variant: 'page', renderFactorySlot });
    }
    const tabs = [
      { id: 'host', label: t('hc.tabHost') },
      { id: 'files', label: t('hc.tabFiles') },
    ];
    const onTabKey = (event: any) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const next = tab === 'host' ? 'files' : 'host';
      setTab(next);
      if (typeof document !== 'undefined') {
        const el = document.getElementById('dsh-rw-tab-' + next);
        if (el && typeof el.focus === 'function') el.focus();
      }
    };
    return React.createElement(
      'div',
      { className: 'dsh-rw-hc-shell', 'data-dsh-remote-wsl': 'host-shell' },
      React.createElement(
        'div',
        { className: 'dsh-rw-hc-tabbar', role: 'tablist', 'aria-label': t('hc.tabsLabel') },
        tabs.map((item: any) => React.createElement(
          'button',
          {
            key: item.id,
            id: 'dsh-rw-tab-' + item.id,
            type: 'button',
            role: 'tab',
            className: 'dsh-rw-hc-tab',
            'data-dsh-remote-wsl': 'host-tab',
            'data-tab': item.id,
            'aria-selected': tab === item.id,
            'aria-controls': 'dsh-rw-tabpanel-' + item.id,
            tabIndex: tab === item.id ? 0 : -1,
            onClick: () => setTab(item.id),
            onKeyDown: onTabKey,
          },
          item.label,
        )),
      ),
      React.createElement(
        'div',
        {
          className: 'dsh-rw-hc-tabpanel',
          id: 'dsh-rw-tabpanel-' + tab,
          role: 'tabpanel',
          'aria-labelledby': 'dsh-rw-tab-' + tab,
          'data-dsh-remote-wsl': 'host-tabpanel',
        },
        tab === 'host'
          ? React.createElement(HostConsole, { ctx, api, i18n, variant: 'page', renderFactorySlot })
          : React.createElement(Explorer, {}),
      ),
    );
  }

  function HostChip(props: any) {
    useI18n(i18n);
    const t = i18n.t;
    const host = props && typeof props.useProjection === 'function' ? props.useProjection('workingDirectoryHost') : null;
    const workingDirectory = props && typeof props.useProjection === 'function' ? props.useProjection('workingDirectory') : null;
    const context = hostContextFromProjection(host, workingDirectory);
    const [open, setOpen] = React.useState(false);
    const chipRef = React.useRef(null);
    const modalRef = React.useRef(null);
    const shellRef = React.useRef(null);
    const resizeRef = React.useRef(null);
    const badgeRef = React.useRef(null);
    const DIALOG_WIDTH_KEY = 'dsh-remote-wsl.hostDialogWidth';
    const DIALOG_MIN_WIDTH = 480;
    const [dialogWidth, setDialogWidth] = React.useState(null);
    // 宽度记忆：只接受合法像素值；非法/不可用（无痕/禁用存储）时回到默认 min(980px,100%)。
    React.useEffect(() => {
      try {
        if (typeof localStorage === 'undefined') return;
        const saved = Number(localStorage.getItem(DIALOG_WIDTH_KEY));
        if (Number.isFinite(saved) && saved >= DIALOG_MIN_WIDTH) setDialogWidth(Math.round(saved));
      } catch {
        /* 存储不可用就保持默认宽度 */
      }
    }, []);
    // 卸载兜底：拖动中宿主被卸载时取消待绘制的帧并还原页面光标/选区。
    React.useEffect(() => () => {
      const drag = resizeRef.current;
      resizeRef.current = null;
      if (!drag) return;
      if (drag.raf !== null && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(drag.raf);
        } catch {
          /* ignore */
        }
      }
      try {
        const body = typeof document !== 'undefined' ? document.body : null;
        if (body) {
          body.style.cursor = drag.prevCursor ?? '';
          body.style.userSelect = drag.prevUserSelect ?? '';
        }
      } catch {
        /* ignore */
      }
    }, []);
    const dialogMaxWidth = () => {
      // 以遮罩层的真实内宽为准（不含滚动条），拿不到再退回 window.innerWidth。
      let vw = 0;
      try {
        const overlay = shellRef.current && shellRef.current.parentElement;
        if (overlay && overlay.clientWidth > 0) vw = overlay.clientWidth;
      } catch {
        /* 回退 window.innerWidth */
      }
      if (!vw && typeof window !== 'undefined' && window.innerWidth) vw = window.innerWidth;
      return Math.max(DIALOG_MIN_WIDTH, (vw || 1200) - 48);
    };
    const clampDialogWidth = (value: number) =>
      Math.round(Math.max(DIALOG_MIN_WIDTH, Math.min(value, dialogMaxWidth())));
    // 拖动中只写 DOM style（不触发整棵 HostConsole 重渲染）；松手/键盘操作才提交到 state + localStorage。
    const previewDialogWidth = (value: number) => {
      const next = clampDialogWidth(value);
      if (shellRef.current) shellRef.current.style.width = `${next}px`;
      return next;
    };
    const commitDialogWidth = (value: number) => {
      const next = previewDialogWidth(value);
      setDialogWidth(next);
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(DIALOG_WIDTH_KEY, String(next));
      } catch {
        /* 存储失败不影响本次宽度 */
      }
    };
    // 拖动期间的外围反馈：全页锁定光标/选区、强调弹框描边、显示实时宽度徽标；结束/取消还原。
    const setResizeChrome = (drag, active: boolean) => {
      try {
        if (typeof document !== 'undefined' && document.body) {
          document.body.style.cursor = active ? 'col-resize' : drag.prevCursor ?? '';
          document.body.style.userSelect = active ? 'none' : drag.prevUserSelect ?? '';
        }
      } catch {
        /* 样式还原失败不影响结束拖动 */
      }
      if (shellRef.current) {
        if (active) shellRef.current.setAttribute('data-resizing', 'true');
        else shellRef.current.removeAttribute('data-resizing');
      }
      try {
        if (active) drag.handle?.setAttribute?.('data-active', 'true');
        else drag.handle?.removeAttribute?.('data-active');
      } catch {
        /* ignore */
      }
      const badge = badgeRef.current;
      if (badge) {
        if (active) {
          badge.textContent = Math.round(drag.next) + ' px';
          badge.setAttribute('data-show', 'true');
        } else {
          badge.removeAttribute('data-show');
        }
      }
    };
    // 一帧只做一次布局写入：按最近的指针位置算宽度。DSH 会话内容宽度手柄的对称规则——
    // 弹框在遮罩里居中，被拖的边向外走 Δ，对边镜像也走 Δ，总宽度变化 2Δ（宽度是居中列，不由单边锚定）。
    const applyDragFrame = (drag) => {
      const delta = drag.side === 'left' ? drag.startX - drag.clientX : drag.clientX - drag.startX;
      const next = Math.round(Math.max(DIALOG_MIN_WIDTH, Math.min(drag.startWidth + delta * 2, drag.maxWidth)));
      drag.next = next;
      const shell = shellRef.current;
      if (shell) shell.style.width = `${next}px`;
      const badge = badgeRef.current;
      if (badge) badge.textContent = `${next} px`;
      try {
        const handle = drag.handle;
        if (handle && typeof handle.style?.setProperty === 'function') {
          const y = Math.max(0, Math.min(drag.clientY - drag.handleTop, drag.handleHeight));
          handle.style.setProperty('--dsh-rw-hc-handle-y', `${y}px`);
        }
      } catch {
        /* 指示线只是视觉反馈 */
      }
    };
    const scheduleDragFrame = (drag) => {
      if (drag.raf !== null) return;
      if (typeof requestAnimationFrame !== 'function') {
        applyDragFrame(drag);
        return;
      }
      drag.raf = requestAnimationFrame(() => {
        drag.raf = null;
        if (resizeRef.current === drag) applyDragFrame(drag);
      });
    };
    const finishResize = (commit: boolean) => {
      const drag = resizeRef.current;
      if (!drag) return;
      if (drag.keyHandler && typeof window !== 'undefined') {
        window.removeEventListener('keydown', drag.keyHandler, true);
        drag.keyHandler = null;
      }
      if (drag.raf !== null && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(drag.raf);
        } catch {
          /* ignore */
        }
        drag.raf = null;
      }
      // 把尚未绘制到最后一帧的位移同步落下，避免松手时比指针少一截。
      applyDragFrame(drag);
      resizeRef.current = null;
      try {
        drag.handle?.releasePointerCapture?.(drag.pointerId);
      } catch {
        /* ignore */
      }
      const shell = shellRef.current;
      if (!commit) {
        // 取消（Esc / 关闭弹框）：恢复到按下前的内联宽度，不写存储。
        drag.next = drag.startWidth;
        if (shell) shell.style.width = drag.prevInlineWidth;
      }
      if (shell) {
        // 先让本次宽度写入在 transition:none 下生效，再恢复过渡，避免松手/取消时补一段 160ms 动画。
        void shell.offsetWidth;
        shell.style.transition = drag.prevTransition;
      }
      setResizeChrome(drag, false);
      if (commit && drag.next !== drag.startWidth) commitDialogWidth(drag.next);
    };
    const beginResize = (side) => (event) => {
      if (event.button !== 0 || !shellRef.current) return;
      event.preventDefault();
      const shell = shellRef.current;
      const handle = event.currentTarget;
      const shellBox = shell.getBoundingClientRect();
      const handleBox = handle.getBoundingClientRect();
      const body = typeof document !== 'undefined' ? document.body : null;
      const drag = {
        side,
        pointerId: event.pointerId,
        startX: event.clientX,
        clientX: event.clientX,
        startWidth: shellBox.width,
        // 最大宽度在按下时算一次并缓存：拖动过程中不再读布局，避免每次 pointermove 强制回流。
        maxWidth: dialogMaxWidth(),
        next: shellBox.width,
        raf: null,
        prevInlineWidth: shell.style.width,
        prevTransition: shell.style.transition,
        handle,
        handleTop: handleBox.top,
        handleHeight: handleBox.height || shellBox.height,
        prevCursor: body ? body.style.cursor : '',
        prevUserSelect: body ? body.style.userSelect : '',
        keyHandler: null,
      };
      try {
        const y = Math.max(0, Math.min(event.clientY - drag.handleTop, drag.handleHeight));
        handle.style.setProperty('--dsh-rw-hc-handle-y', `${y}px`);
      } catch {
        /* ignore */
      }
      // 拖动中 Esc 只取消拖动、不关闭弹框：window 捕获阶段先于 useDialogFocus 的 document 捕获监听，
      // 在这里拦截并还原，避免焦点监听把整个 dialog 关掉。
      drag.keyHandler = (ev) => {
        if (ev.key !== 'Escape' || resizeRef.current !== drag) return;
        ev.preventDefault();
        ev.stopPropagation();
        finishResize(false);
      };
      if (typeof window !== 'undefined') window.addEventListener('keydown', drag.keyHandler, true);
      resizeRef.current = drag;
      // 拖动期间彻底关掉宽度过渡（内联优先于样式表），保证每一帧直接跟手。
      shell.style.transition = 'none';
      setResizeChrome(drag, true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* 旧引擎不支持指针捕获时仍可依赖冒泡事件 */
      }
    };
    const moveResize = (event) => {
      const drag = resizeRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      // 只记最新指针位置，布局写入合并到每帧一次（高回报率鼠标也不会打爆主线程）。
      drag.clientX = event.clientX;
      scheduleDragFrame(drag);
    };
    const endResize = (event) => {
      const drag = resizeRef.current;
      if (!drag) return;
      if (event && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
      finishResize(true);
    };
    const resetDialogWidth = () => {
      try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(DIALOG_WIDTH_KEY);
      } catch {
        /* ignore */
      }
      if (shellRef.current) shellRef.current.style.width = '';
      setDialogWidth(null);
    };
    const keyResize = (side) => (event) => {
      if (event.key === 'Escape' && resizeRef.current) {
        // 拖动中按 Esc：取消本次预览，回到按下前的宽度，不提交也不写存储。
        event.preventDefault();
        event.stopPropagation();
        finishResize(false);
        return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      const current = shellRef.current ? shellRef.current.getBoundingClientRect().width : dialogWidth ?? 980;
      const step = event.shiftKey ? 64 : 24;
      // 与拖拽方向保持一致：左柄 ← 变宽、右柄 → 变宽。
      const widen = event.key === 'ArrowRight' ? side === 'right' : event.key === 'ArrowLeft' ? side === 'left' : null;
      const target =
        event.key === 'Home'
          ? DIALOG_MIN_WIDTH
          : event.key === 'End'
            ? dialogMaxWidth()
            : current + (widen ? step : -step);
      commitDialogWidth(target);
    };
    const resizeHandle = (side) =>
      React.createElement('button', {
        type: 'button',
        className: 'dsh-rw-hc-resize dsh-rw-hc-resize--' + side,
        role: 'separator',
        tabIndex: 0,
        'aria-orientation': 'vertical',
        'aria-label': t('hc.resizeWidth'),
        title: t('hc.resizeWidth'),
        'aria-valuemin': DIALOG_MIN_WIDTH,
        'aria-valuemax': dialogMaxWidth(),
        'aria-valuenow': dialogWidth === null ? undefined : dialogWidth,
        onPointerDown: beginResize(side),
        onPointerMove: moveResize,
        onPointerUp: endResize,
        onPointerCancel: endResize,
        onLostPointerCapture: endResize,
        onDoubleClick: resetDialogWidth,
        onKeyDown: keyResize(side),
      });
    const close = React.useCallback(() => {
      // 拖动中关闭弹框：丢弃本次预览并还原光标/选区锁定；下次打开从居中重新开始。
      finishResize(false);
      setOpen(false);
      if (chipRef.current && typeof chipRef.current.focus === 'function') chipRef.current.focus();
    }, []);
    useDialogFocus(open, modalRef, close, '[data-autofocus]');
    if (context.kind === 'other') return null;
    const label = context.kind === 'wsl' ? context.name : t('hc.local');
    const detail = t(context.kind === 'wsl' ? 'hc.chipTipWsl' : 'hc.localSession');
    const title = detail + (context.cwd ? '\n' + context.cwd : '');
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-rw-hc-chip',
          'data-kind': context.kind,
          'data-dsh-remote-wsl': 'host-chip',
          ref: chipRef,
          title,
          'aria-label': label + ' · ' + detail,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          onClick: () => setOpen(true),
        },
        React.createElement('span', { className: 'dsh-rw-hc-chip-icon' }, React.createElement(IconMonitor, { size: 13 })),
        React.createElement('span', { className: 'dsh-rw-hc-chip-label' }, label),
        React.createElement('span', { className: 'dsh-rw-hc-chip-tail', 'aria-hidden': true }, '›'),
      ),
      open && typeof document !== 'undefined'
        ? createPortal(
            React.createElement(
              'div',
              { className: 'dsh-rw-hc-overlay', onMouseDown: (e: any) => { if (e.target === e.currentTarget) close(); } },
              React.createElement(
                'div',
                {
                  className: 'dsh-rw-hc-dialog-shell',
                  ref: shellRef,
                  style: dialogWidth === null ? undefined : { width: `${dialogWidth}px` },
                  'data-dsh-remote-wsl': 'host-dialog-shell',
                },
                React.createElement(
                  'div',
                  { className: 'dsh-rw-hc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('hc.dialogTitle'), ref: modalRef, tabIndex: -1 },
                  React.createElement(
                    'div',
                    { className: 'dsh-rw-hc-modal-head' },
                    React.createElement('div', { className: 'dsh-rw-hc-modal-title' }, React.createElement(IconMonitor, { size: 15 }), React.createElement('span', null, t('hc.dialogTitle'))),
                    React.createElement('button', { type: 'button', className: 'dsh-rw-hc-iconbtn', onClick: close, 'aria-label': t('hc.close'), 'data-autofocus': true }, '×'),
                  ),
                  React.createElement('div', { className: 'dsh-rw-hc-modal-body' }, React.createElement(HostConsole, { ctx, api, i18n, variant: 'dialog', onClose: close, renderFactorySlot: props && props.renderFactorySlot })),
                ),
                React.createElement('span', { className: 'dsh-rw-hc-resize-badge', ref: badgeRef, 'aria-hidden': true }),
                resizeHandle('left'),
                resizeHandle('right'),
              ),
            ),
            document.body,
          )
        : null,
    );
  }

  return { HostCenter, HostChip };
}
