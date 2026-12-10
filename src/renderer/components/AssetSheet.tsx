import type { ReactNode } from 'react';
import type {
  AssetSummary,
  AssetVersionSummary,
  AssetVersionStatus,
} from '../../contracts/ipc.js';
import { formatDateTime, shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Badge, Button } from './ui.js';
import { Sheet } from './Sheet.js';

/**
 * 资产与版本 Sheet（Issue #42、DESIGN.md §4）：左侧资产列表、右侧版本与状态。
 *
 * 所有数据来自 `asset:list` / `asset:versions`；加载失败显示错误和重试，空列表不伪装成
 * 「已加载但没有」。文件正文不在 IPC 里，因此这里只展示路径、哈希与字节数。
 */

export type AssetLoadError = { readonly code: string; readonly message: string };

export type AssetSheetProps = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly assets: readonly AssetSummary[];
  readonly error: AssetLoadError | undefined;
  readonly selectedAsset: AssetSummary | undefined;
  readonly versionsStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly versions: readonly AssetVersionSummary[];
  readonly versionsError: AssetLoadError | undefined;
  /** `versions` 从「版本」入口打开时优先把焦点放在右侧。 */
  readonly focus: 'assets' | 'versions';
  readonly onSelectAsset: (assetId: string) => void;
  readonly onReload: () => void;
  readonly onReloadVersions: () => void;
  readonly onClose: () => void;
};

const STATUS_TONE: Readonly<Record<AssetVersionStatus, 'accent' | 'warning' | 'neutral'>> = {
  published: 'accent',
  candidate: 'warning',
  stale: 'warning',
  archived: 'neutral',
};

function ListError(props: {
  error: AssetLoadError;
  template: string;
  retry: string;
  onRetry: () => void;
}): ReactNode {
  return (
    <div className="banner" data-severity="error" role="alert">
      <span>
        {fill(props.template, { code: props.error.code, message: props.error.message })}
      </span>
      <Button onClick={props.onRetry}>{props.retry}</Button>
    </div>
  );
}

export function AssetSheet(props: AssetSheetProps): ReactNode {
  return (
    <Sheet
      titleId="asset-sheet-title"
      title={T.assetSheet.title}
      subtitle={T.assetSheet.subtitle}
      closeLabel={T.assetSheet.close}
      wide
      onClose={props.onClose}
    >
      <div className="asset-sheet" data-focus={props.focus}>
        <section className="asset-column" aria-label={T.assetSheet.assets}>
          <div className="sheet-section-head">
            <span>{T.assetSheet.assets}</span>
            <span>{props.assets.length}</span>
          </div>
          {props.status === 'loading' || props.status === 'idle' ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.loading}
            </div>
          ) : null}
          {props.status === 'error' && props.error !== undefined ? (
            <ListError
              error={props.error}
              template={T.assetSheet.loadFailed}
              retry={T.assetSheet.retry}
              onRetry={props.onReload}
            />
          ) : null}
          {props.status === 'ready' && props.assets.length === 0 ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.empty}
            </div>
          ) : null}
          {props.status === 'ready' && props.assets.length > 0 ? (
            <ul className="asset-list">
              {props.assets.map((asset) => (
                <li key={asset.assetId}>
                  <button
                    type="button"
                    className="asset-row"
                    aria-current={asset.assetId === props.selectedAsset?.assetId}
                    onClick={() => props.onSelectAsset(asset.assetId)}
                  >
                    <span className="asset-row-id">{asset.assetId}</span>
                    <Badge tone="neutral">{T.assetSheet.kinds[asset.kind]}</Badge>
                    {asset.currentVersion === undefined ? null : (
                      <Badge tone="accent">
                        {T.rail.versionPrefix}
                        {asset.currentVersion}
                      </Badge>
                    )}
                    {asset.currentStatus === undefined ? null : (
                      <span className="asset-row-status">
                        {T.assetSheet.statuses[asset.currentStatus]}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="version-column" aria-label={T.assetSheet.versions}>
          <div className="sheet-section-head">
            <span>{T.assetSheet.versions}</span>
            {props.selectedAsset === undefined ? null : (
              <code title={props.selectedAsset.assetId}>{props.selectedAsset.assetId}</code>
            )}
          </div>
          {props.selectedAsset === undefined ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.selectHint}
            </div>
          ) : null}
          {props.selectedAsset !== undefined &&
          (props.versionsStatus === 'loading' || props.versionsStatus === 'idle') ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.versionsLoading}
            </div>
          ) : null}
          {props.selectedAsset !== undefined &&
          props.versionsStatus === 'error' &&
          props.versionsError !== undefined ? (
            <ListError
              error={props.versionsError}
              template={T.assetSheet.versionsFailed}
              retry={T.assetSheet.retry}
              onRetry={props.onReloadVersions}
            />
          ) : null}
          {props.selectedAsset !== undefined &&
          props.versionsStatus === 'ready' &&
          props.versions.length === 0 ? (
            <div className="sheet-note" role="status">
              {T.assetSheet.versionsEmpty}
            </div>
          ) : null}
          {props.selectedAsset !== undefined &&
          props.versionsStatus === 'ready' &&
          props.versions.length > 0 ? (
            <ul className="version-list">
              {props.versions.map((version) => (
                <li key={version.version} className="version-row">
                  <div className="version-row-head">
                    <code className="version-number">
                      {T.rail.versionPrefix}
                      {version.version}
                    </code>
                    <Badge tone={STATUS_TONE[version.status]}>
                      {T.assetSheet.statuses[version.status]}
                    </Badge>
                    {version.version === props.selectedAsset?.currentVersion ? (
                      <Badge tone="accent">{T.assetSheet.current}</Badge>
                    ) : null}
                  </div>
                  <div className="version-row-meta">
                    <span>
                      {T.assetSheet.hash}{' '}
                      <code title={version.contentHash}>{shortHash(version.contentHash)}</code>
                    </span>
                    <span>
                      {T.assetSheet.created} {formatDateTime(version.createdAt)}
                    </span>
                    {version.publishedAt === undefined ? null : (
                      <span>
                        {T.assetSheet.published} {formatDateTime(version.publishedAt)}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    </Sheet>
  );
}
