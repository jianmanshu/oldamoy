FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package.json server.js Procfile ./
COPY public ./public
COPY data ./data
COPY README.md ./
COPY 00_检索索引与工具 ./00_检索索引与工具
COPY 01_老地图与海图 ./01_老地图与海图
COPY 02_地方志与中文古籍 ./02_地方志与中文古籍
COPY 03_西文与日文近代文献 ./03_西文与日文近代文献
COPY 04_历史照片与影像 ./04_历史照片与影像
COPY 05_侨批报刊与民间杂件 ./05_侨批报刊与民间杂件
COPY 06_考证笔记与专题研究 ./06_考证笔记与专题研究
COPY 07_厦门方言与音韵文献 ./07_厦门方言与音韵文献
COPY 08_厦门人文民俗与艺文 ./08_厦门人文民俗与艺文
COPY 09_厦门饮食物产与茶俗 ./09_厦门饮食物产与茶俗

USER node

EXPOSE 8080

CMD ["node", "server.js"]
