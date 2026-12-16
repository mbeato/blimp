def arrival(departure, minutes):
    hour, minute = map(int, departure.split(":"))
    hour, minute = divmod(hour * 60 + minute + minutes, 60)
    return f"{hour % 24:02}:{minute:02}"
