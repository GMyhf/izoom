// 白板字体从自己的站点加载，不去境外 CDN。白板库一加载就读取这个值，所以要在页面入口最先引入
(window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = '/board/';
