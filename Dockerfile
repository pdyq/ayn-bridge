FROM denoland/deno:2.9.5

WORKDIR /app

COPY deno.json deno.lock ./
RUN deno install server.ts

COPY server.ts ./

ENV PORT=8001

EXPOSE 8001

CMD ["deno", "task", "start"]
