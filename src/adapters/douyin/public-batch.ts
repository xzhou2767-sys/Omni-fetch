import {AppError} from '../../core/errors.js';
/** Positive out-of-scope indicators are rejected, never used to unlock content. */
export function assertDouyinPublicBatch(native:unknown):void{
 const walk=(value:unknown):void=>{if(!value||typeof value!=='object')return;
  if(Array.isArray(value)){for(const item of value)walk(item);return;}
  const r=value as Record<string,unknown>;
  if(typeof r.aweme_id==='string'){
   const status=r.status as Record<string,unknown>|undefined,series=r.series_info as Record<string,unknown>|undefined,video=r.video as Record<string,unknown>|undefined;
   if(status&&typeof status==='object'&&(status.is_delete===true||status.is_prohibited===true||typeof status.private_status==='number'&&status.private_status!==0)||series?.is_charge_series===1||video?.has_drm===true||video?.is_drm===true)throw new AppError('unsupported','当前批次含删除、私密、付费系列或 DRM 标志；不返回或缓存该批原料');
  }
  for(const item of Object.values(r))walk(item);
 };walk(native);
}
