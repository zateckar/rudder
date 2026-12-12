#!/bin/bash
# Simple HTTP server using netcat to serve metrics JSON on localhost:9100
#
# The listen address is given as a positional argument, not with -s. A bare
# `-l -p 9100` listens on every interface, which publishes host metrics to
# anything that can reach the worker. The positional form is the one both
# netcat-openbsd (Debian) and nmap-ncat (RHEL) accept for binding.
while true; do
  {
    echo -ne "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n"
    cat /tmp/rudder-metrics.json 2>/dev/null || echo '{}'
  } | nc -l -q 1 127.0.0.1 9100 || sleep 1
done
