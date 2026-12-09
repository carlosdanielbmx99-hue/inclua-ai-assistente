FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./server.mjs
COPY www ./www
ENV PORT=8787
ENV LEADERBOARD_FILE=/data/leaderboard.json
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.mjs"]
