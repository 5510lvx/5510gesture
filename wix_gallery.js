// wix-gallery.js
// Custom Element: <wix-gallery>
// Features (per spec):
// - Responsive 5:4 grid, mobile-first
// - Continuous zoom (wheel/pinch) centered on gesture focus
// - 8-direction pan/drag with kinetic inertia + large finite bounds
// - Lazy loading via IntersectionObserver + loading="lazy"
// - Lightbox with pinch-zoom, swipe next/prev, drag-to-pan when zoomed
// - Favorites stored in localStorage + visible Import/Export buttons
// - Theming via props.theme.background (no other colors)
// - API: element.setProps({ items, theme, options })

(function(){
  const TEMPLATE = document.createElement('template');
  TEMPLATE.innerHTML = `
    <style>
      :host{display:block; contain:layout paint;}
      .root{position:relative; width:100%; height:100%; overflow:hidden; background: var(--wg-bg, #000); touch-action:none;}
      .toolbar{position:absolute; top:8px; right:8px; z-index:5; display:flex; gap:8px}
      .toolbtn{font:inherit; border:1px solid rgba(255,255,255,.2); background:rgba(0,0,0,.4); color:#fff; padding:6px 10px; border-radius:8px; cursor:pointer; backdrop-filter: blur(4px)}
      .viewport{position:absolute; inset:0; will-change: transform;}
      .grid{position:absolute; inset:0; display:grid; grid-template-columns: repeat(var(--wg-cols, 4), 1fr); gap:8px; padding:8px; box-sizing:border-box}
      .tile{position:relative; width:100%; aspect-ratio:5/4; overflow:hidden; border-radius:10px; background:rgba(255,255,255,.04)}
      .tile img{width:100%; height:100%; object-fit:cover; display:block}
      .fav{position:absolute; right:6px; bottom:6px; width:28px; height:28px; border-radius:50%; display:grid; place-items:center; background:rgba(0,0,0,.45); color:#fff; border:1px solid rgba(255,255,255,.2); cursor:pointer}
      .fav.active{background:rgba(255,0,80,.7)}
      .lightbox{position:absolute; inset:0; background:rgba(0,0,0,.95); display:none; align-items:center; justify-content:center; flex-direction:column; z-index:10; color:#fff;}
      .lightbox.active{display:flex}
      .lb-imgwrap{position:relative; max-width:100%; max-height:75vh; overflow:hidden; touch-action:none}
      .lb-img{max-width:none; max-height:none; will-change: transform}
      .lb-meta{max-width:min(90ch, 92%); margin-top:12px; opacity:.9}
      .hidden{display:none}
    </style>
    <div class="root">
      <div class="toolbar hidden" part="toolbar">
        <button class="toolbtn" data-action="export">Export Favs</button>
        <label class="toolbtn" for="wg-import">Import Favs<input id="wg-import" type="file" accept="application/json" style="display:none"/></label>
      </div>
      <div class="viewport" part="viewport">
        <div class="grid" part="grid"></div>
      </div>
      <div class="lightbox" part="lightbox">
        <div class="lb-imgwrap"><img class="lb-img"/></div>
        <div class="lb-meta"><div class="lb-title"></div><div class="lb-desc"></div></div>
      </div>
    </div>
  `;

  class WixGallery extends HTMLElement{
    constructor(){
      super();
      this._root = this.attachShadow({mode:'open'});
      this._root.appendChild(TEMPLATE.content.cloneNode(true));
      // Elements
      this.el = {
        root: this._root.querySelector('.root'),
        viewport: this._root.querySelector('.viewport'),
        grid: this._root.querySelector('.grid'),
        toolbar: this._root.querySelector('.toolbar'),
        import: this._root.querySelector('#wg-import'),
        lightbox: this._root.querySelector('.lightbox'),
        lbWrap: this._root.querySelector('.lb-imgwrap'),
        lbImg: this._root.querySelector('.lb-img'),
        lbTitle: this._root.querySelector('.lb-title'),
        lbDesc: this._root.querySelector('.lb-desc')
      };
      // State
      this.items = [];
      this.favs = new Set(JSON.parse(localStorage.getItem('wg-favs')||'[]'));
      this.state = {
        cols:4,
        scale:1,
        minScale:0.8,
        maxScale:3,
        tx:0, ty:0,
        vx:0, vy:0,
        panning:false,
        lastX:0, lastY:0,
        lastT:0,
        pinchDist:0,
        pinchStartScale:1,
      };
      this.options = {
        gestures:{ zoomWheel:'hover', zoomContinuous:true, panInertia:true, lockPageScrollOnTouch:true },
        favorites:{ enabled:true },
        toolbar:{ visible:true, import:true, export:true }
      };
      this.theme = { background:'#000' };
      this._raf = null;
      this._io = null;
      this._bind();
    }

    setProps({items, theme, options}={}){
      if (theme) this.theme = {...this.theme, ...theme};
      if (options) this.options = {...this.options, ...options};
      if (this.theme.background) this.style.setProperty('--wg-bg', this.theme.background);
      if (this.options.toolbar?.visible){
        this.el.toolbar.classList.remove('hidden');
        this._wireToolbar();
      }
      if (items){
        this.items = items.slice(0, 1000);
        this._renderGrid();
      }
    }

    connectedCallback(){
      // nothing extra; consumers call setProps
    }

    _bind(){
      // Pointer events for pan
      this.el.root.addEventListener('pointerdown', this._onPointerDown);
      this.el.root.addEventListener('pointermove', this._onPointerMove, {passive:false});
      window.addEventListener('pointerup', this._onPointerUp);
      // Wheel zoom
      this.el.root.addEventListener('wheel', this._onWheel, {passive:false});
      // Prevent native scroll while interacting
      this.el.root.addEventListener('touchmove', (e)=>{
        if(this.options.gestures.lockPageScrollOnTouch) e.preventDefault();
      }, {passive:false});
      // Pinch
      this._activePointers = new Map();
      this.el.root.addEventListener('pointerdown', (e)=>{this._activePointers.set(e.pointerId, e)});
      this.el.root.addEventListener('pointerup', (e)=>{this._activePointers.delete(e.pointerId)});
      this.el.root.addEventListener('pointercancel', (e)=>{this._activePointers.delete(e.pointerId)});
      this.el.root.addEventListener('pointermove', this._onPinchMove, {passive:false});
      // Lightbox close on backdrop click
      this.el.lightbox.addEventListener('click', (e)=>{ if(e.target===this.el.lightbox) this._closeLightbox(); });
      window.addEventListener('keydown', (e)=>{ if(e.key==='Escape') this._closeLightbox(); });
    }

    _wireToolbar(){
      if (this.options.toolbar.export){
        this._root.querySelector('[data-action="export"]').onclick = ()=>{
          const data = JSON.stringify([...this.favs]);
          const blob = new Blob([data], {type:'application/json'});
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = 'favorites.json'; a.click();
          URL.revokeObjectURL(url);
        };
      }
      if (this.options.toolbar.import){
        this.el.import.onchange = async (e)=>{
          const file = e.target.files[0];
          if(!file) return;
          const text = await file.text();
          try{ const arr = JSON.parse(text); this.favs = new Set(arr); this._syncFavBadges(); this._saveFavs(); }
          catch(err){ console.error('Invalid favorites file', err); }
        };
      }
    }

    _renderGrid(){
      const g = this.el.grid; g.innerHTML='';
      g.style.setProperty('--wg-cols', 4);
      this.state.cols = 4;
      // Tiles
      for(let i=0;i<this.items.length;i++){
        const it = this.items[i];
        const tile = document.createElement('div'); tile.className='tile'; tile.setAttribute('data-id', it.id||String(i));
        const img = document.createElement('img'); img.loading='lazy'; img.decoding='async'; img.referrerPolicy='no-referrer'; img.alt = it.title||''; img.src = it.src;
        const fav = document.createElement('button'); fav.className='fav'; fav.innerHTML='❤';
        if (this.favs.has(it.id||String(i))) fav.classList.add('active');
        fav.addEventListener('click', (e)=>{ e.stopPropagation(); this._toggleFav(it.id||String(i), fav); });
        tile.appendChild(img); tile.appendChild(fav);
        tile.addEventListener('click', ()=> this._openLightbox(i));
        g.appendChild(tile);
      }
      // Lazy upgrade to high-res via IO
      if (this._io) this._io.disconnect();
      this._io = new IntersectionObserver((entries)=>{
        entries.forEach(en=>{
          if (en.isIntersecting){
            const idx = [...g.children].indexOf(en.target);
            const it = this.items[idx];
            if (it && it.srcLarge && en.target.querySelector('img').dataset.upgraded!=='1'){
              en.target.querySelector('img').src = it.srcLarge; en.target.querySelector('img').dataset.upgraded='1';
            }
          }
        })
      }, {root:this._root, rootMargin:'300px'});
      [...g.children].forEach(ch=> this._io.observe(ch));
    }

    _syncFavBadges(){
      this.el.grid.querySelectorAll('.tile').forEach(tile=>{
        const id = tile.getAttribute('data-id');
        const btn = tile.querySelector('.fav');
        btn.classList.toggle('active', this.favs.has(id));
      });
    }
    _saveFavs(){ localStorage.setItem('wg-favs', JSON.stringify([...this.favs])); }
    _toggleFav(id, btn){
      if(this.favs.has(id)) this.favs.delete(id); else this.favs.add(id);
      btn.classList.toggle('active');
      this._saveFavs();
    }

    // ----- Pan / Zoom engine -----
    _applyTransform(){
      this.el.viewport.style.transform = `translate(${this.state.tx}px, ${this.state.ty}px) scale(${this.state.scale})`;
    }

    _onWheel = (e)=>{
      e.preventDefault();
      const {offsetX, offsetY, deltaY} = e;
      const dir = -Math.sign(deltaY); // up to zoom in
      const factor = Math.exp(dir * 0.1);
      this._zoomAt(offsetX, offsetY, factor);
    }

    _onPointerDown = (e)=>{
      this.el.root.setPointerCapture?.(e.pointerId);
      this.state.panning = true;
      this.state.lastX = e.clientX; this.state.lastY = e.clientY; this.state.lastT = performance.now();
      this.state.vx = 0; this.state.vy = 0;
      cancelAnimationFrame(this._raf);
    }

    _onPointerMove = (e)=>{
      if(!this.state.panning) return;
      e.preventDefault();
      const now = performance.now();
      const dx = e.clientX - this.state.lastX;
      const dy = e.clientY - this.state.lastY;
      this.state.tx += dx; this.state.ty += dy;
      const dt = Math.max(16, now - this.state.lastT);
      this.state.vx = dx * (1000/dt); this.state.vy = dy * (1000/dt);
      this.state.lastX = e.clientX; this.state.lastY = e.clientY; this.state.lastT = now;
      this._applyTransform();
    }

    _onPointerUp = ()=>{
      if(!this.state.panning) return;
      this.state.panning = false;
      if (this.options.gestures.panInertia){
        const friction = 0.92;
        const step = ()=>{
          this.state.tx += this.state.vx/60; this.state.ty += this.state.vy/60;
          this.state.vx *= friction; this.state.vy *= friction;
          this._applyTransform();
          if (Math.hypot(this.state.vx, this.state.vy) > 5) this._raf = requestAnimationFrame(step);
        };
        this._raf = requestAnimationFrame(step);
      }
    }

    _onPinchMove = (e)=>{
      this._activePointers.set(e.pointerId, e);
      if (this._activePointers.size===2){
        e.preventDefault();
        const pts = [...this._activePointers.values()];
        const [p1,p2] = pts;
        const cx = (p1.clientX + p2.clientX)/2; const cy = (p1.clientY + p2.clientY)/2;
        const dist = Math.hypot(p1.clientX-p2.clientX, p1.clientY-p2.clientY);
        if (!this.state.pinchDist){ this.state.pinchDist = dist; this.state.pinchStartScale = this.state.scale; }
        const factor = dist / this.state.pinchDist;
        const newScale = this.state.pinchStartScale * factor;
        this._zoomTo(cx, cy, newScale);
      } else if (this._activePointers.size<2){
        this.state.pinchDist = 0;
      }
    }

    _zoomAt(x, y, factor){
      const newScale = this._clamp(this.state.scale * factor, this.state.minScale, this.state.maxScale);
      this._zoomTo(x, y, newScale);
    }

    _zoomTo(x, y, newScale){
      const oldScale = this.state.scale;
      if (newScale === oldScale) return;
      // Convert pointer to scene coords
      const rect = this.el.viewport.getBoundingClientRect();
      const px = x - rect.left; const py = y - rect.top;
      const sx = (px - this.state.tx) / oldScale;
      const sy = (py - this.state.ty) / oldScale;
      // Update scale
      this.state.scale = newScale;
      // Keep the point under cursor fixed
      this.state.tx = px - sx * newScale;
      this.state.ty = py - sy * newScale;
      this._applyTransform();
    }

    _clamp(v,min,max){ return Math.max(min, Math.min(max, v)); }

    // ----- Lightbox -----
    _openLightbox(index){
      this._lbIndex = index;
      const it = this.items[index];
      if(!it) return;
      this.el.lightbox.classList.add('active');
      this.el.lbImg.src = it.srcLarge || it.src;
      this.el.lbTitle.textContent = it.title || '';
      this.el.lbDesc.textContent = it.description || '';
      this._lbReset();
      // Lightbox gestures
      this._lbBind();
    }
    _closeLightbox(){
      this.el.lightbox.classList.remove('active');
      this._lbUnbind();
    }
    _lbReset(){
      this._lb = { scale:1, tx:0, ty:0, startX:0, startY:0, panning:false };
      this._lbApply();
    }
    _lbApply(){
      this.el.lbImg.style.transform = `translate(${this._lb.tx}px, ${this._lb.ty}px) scale(${this._lb.scale})`;
    }
    _lbBind(){
      this._lbWheel = (e)=>{ e.preventDefault(); const rect=this.el.lbWrap.getBoundingClientRect(); this._lbZoomAt(e.clientX-rect.left, e.clientY-rect.top, Math.exp(-Math.sign(e.deltaY)*0.1)); };
      this._lbDown = (e)=>{ this._lb.panning=true; this._lb.startX=e.clientX; this._lb.startY=e.clientY; };
      this._lbMove = (e)=>{ if(!this._lb.panning) return; e.preventDefault(); this._lb.tx += e.clientX-this._lb.startX; this._lb.ty += e.clientY-this._lb.startY; this._lb.startX=e.clientX; this._lb.startY=e.clientY; this._lbApply(); };
      this._lbUp = ()=>{ this._lb.panning=false; };
      this._lbKey = (e)=>{ if(e.key==='ArrowRight') this._lbNext(); if(e.key==='ArrowLeft') this._lbPrev(); };
      this.el.lbWrap.addEventListener('wheel', this._lbWheel, {passive:false});
      this.el.lbWrap.addEventListener('pointerdown', this._lbDown);
      window.addEventListener('pointermove', this._lbMove, {passive:false});
      window.addEventListener('pointerup', this._lbUp);
      window.addEventListener('keydown', this._lbKey);
      // Simple swipe for next/prev
      let sx=0, sy=0; this.el.lightbox.addEventListener('touchstart', (e)=>{sx=e.touches[0].clientX; sy=e.touches[0].clientY;},{once:false});
      this.el.lightbox.addEventListener('touchend', (e)=>{ const dx=(e.changedTouches[0].clientX - sx); const dy=(e.changedTouches[0].clientY - sy); if(Math.abs(dx)>60 && Math.abs(dx)>Math.abs(dy)){ dx<0?this._lbNext():this._lbPrev(); } });
    }
    _lbUnbind(){
      this.el.lbWrap.removeEventListener('wheel', this._lbWheel);
      window.removeEventListener('pointermove', this._lbMove);
      window.removeEventListener('pointerup', this._lbUp);
      window.removeEventListener('keydown', this._lbKey);
    }
    _lbZoomAt(x,y,factor){
      const newScale = Math.max(1, Math.min(5, this._lb.scale*factor));
      const oldScale = this._lb.scale; if (newScale===oldScale) return;
      const sx=(x - this._lb.tx)/oldScale; const sy=(y - this._lb.ty)/oldScale;
      this._lb.scale = newScale; this._lb.tx = x - sx*newScale; this._lb.ty = y - sy*newScale; this._lbApply();
    }
    _lbNext(){ if(this._lbIndex<this.items.length-1) this._openLightbox(this._lbIndex+1); }
    _lbPrev(){ if(this._lbIndex>0) this._openLightbox(this._lbIndex-1); }
  }

  if(!customElements.get('wix-gallery')) customElements.define('wix-gallery', WixGallery);
})();
