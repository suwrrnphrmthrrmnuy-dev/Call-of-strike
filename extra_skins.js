
const EXTRA_SKINS_GLB=Object.assign({},window._EXT_GLB_1||{},window._EXT_GLB_2||{},window._EXT_GLB_3||{});const _extraVMCache={};
const _extraVMType={cyrax_purple:'knife',cyrax_red:'knife',cyrax_yellow:'knife',gaia_knife_green:'knife',gaia_marshal:'gun',ptc_knife:'knife',ptc_operator:'gun',ptc_phantom:'gun',ptc_sheriff:'gun',ptc_vandal:'gun'};
window._extraVMCache=_extraVMCache;
window._hideAllExtraVMs=function(kind){
 Object.keys(_extraVMCache).forEach(k=>{
  if(!kind||_extraVMType[k]===kind){
   const v=_extraVMCache[k];
   if(v&&v.wrap)v.wrap.visible=false;
  }
 });
};
window._loadExtraVM=function(key){
 if(_extraVMCache[key])return _extraVMCache[key];
 const b64=EXTRA_SKINS_GLB[key];if(!b64)return null;
 try{
  const vm=parseGLB(b64,.26,null);
  vm.wrap.visible=false;
  // gaia_marshal is now natively mirrored right-handed with exact Yoru bone alignment!
  playVM(vm,'idle',true,true);
  _extraVMCache[key]=vm;
  return vm;
 }catch(err){console.error('Extra skin load failed:',key,err);return null;}
};
setTimeout(()=>{
 const _gs=GUN_SKINS.find(x=>x.id===S.gunSkin);if(_gs&&_gs.type==='extra_sniper')applyGunSkin(_gs.id);
 const _ks=KNIFE_SKINS.find(x=>x.id===S.knifeSkin);if(_ks&&_ks.type==='extra_knife')applyKnifeSkin(_ks.id);
},500);
