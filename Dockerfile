FROM denoland/deno:2.9.5

WORKDIR /app

COPY deno.json deno.lock server.ts ./
RUN deno install --entrypoint server.ts --frozen

ENV PORT=8001

EXPOSE 8001

CMD ["deno", "task", "start"]
