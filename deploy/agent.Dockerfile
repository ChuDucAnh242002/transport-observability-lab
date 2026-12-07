FROM alpine:3.21
COPY di-agent /usr/local/bin/di-agent
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/di-agent"]
