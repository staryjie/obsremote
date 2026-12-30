FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/obsremote-hub ./cmd/obsremote-hub

FROM alpine:3.20
RUN apk add --no-cache ca-certificates \
    && adduser -D -u 10001 app \
    && mkdir -p /data \
    && chown 10001:10001 /data
USER app
COPY --from=build /out/obsremote-hub /usr/local/bin/obsremote-hub
EXPOSE 8787
ENTRYPOINT ["obsremote-hub"]
