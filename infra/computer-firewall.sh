#!/bin/sh
set -eu

CHAIN=KCB-COMPUTERS
COMPUTERS=kcb-+

command -v iptables >/dev/null || { echo "iptables is not installed" >&2; exit 1; }
iptables -w 30 -n -L DOCKER-USER >/dev/null 2>&1 || { echo "Docker's DOCKER-USER chain is missing: start Docker first" >&2; exit 1; }

# In one step, so a computer that runs meanwhile never finds the chain empty. The second rule: within a computer network
# (Docker's own rules, after this chain, still keep one computer network from another).
iptables-restore -w 30 --noflush <<EOF
*filter
:$CHAIN - [0:0]
-A $CHAIN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A $CHAIN -o $COMPUTERS -j RETURN
-A $CHAIN -p tcp -m multiport --dports 25,465,587,2525 -j DROP
$(for range in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 224.0.0.0/4; do
	echo "-A $CHAIN -d $range -j DROP"
done)
COMMIT
EOF

first() {
	from=$1
	shift
	iptables -w 30 -C "$from" -i "$COMPUTERS" "$@" 2>/dev/null || iptables -w 30 -I "$from" -i "$COMPUTERS" "$@"
}
# Routed traffic from a computer (to the internet, other networks, the LAN) passes the chain; traffic to this host
# itself does not route, so INPUT drops it. Port 9 is refused in a way of its own: the supervisor asks there whether
# these rules are in place (src/supervisor/firewall.ts).
first DOCKER-USER -j "$CHAIN"
first INPUT -m conntrack --ctstate NEW -j DROP
first INPUT -p tcp --dport 9 -j REJECT --reject-with icmp-admin-prohibited
echo "Computer firewall in place (chain $CHAIN)."
