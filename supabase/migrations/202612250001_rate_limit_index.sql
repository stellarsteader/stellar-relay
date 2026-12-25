-- consume_rate deletes expired rows by reset_at on every call.
create index if not exists rate_limits_reset_at on public.rate_limits(reset_at);
